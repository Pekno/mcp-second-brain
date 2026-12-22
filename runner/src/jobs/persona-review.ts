import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Job, JobResult } from './types.js';
import { loadJson, saveJson } from './types.js';
import { hasBrainMcp, runClaude } from '../claude.js';
import type { ClaudeAuth } from '../claude.js';
import { openBrain } from '../brain-client.js';
import { notify } from '../scheduler.js';
import type { RunnerConfig } from '../config.js';
import { languageName, type Lang } from '../lang.js';
import { log } from '../log.js';
import { norm } from '../learned.js';
import { BOOKMARKS_TOPIC } from './instagram-bookmarks.js';
import { firstJsonObject, itemHash, safeTitle, writeDryRun, PROPOSAL_MAX_AGE_DAYS, type Brain } from './memory-consolidate.js';

/**
 * Rewrites old topic personas to the rec 13 rules (short, behavioural, facts moved to a guide note) and
 * flags sentences the notes show to be out of date. Knows no topic: everything it says comes from the
 * brain's own records and `prompts/persona-review.md`. Two manual jobs, like the consolidation: the dry
 * run writes only to STATE_DIR, the apply writes through the brain (`create_note`, then `update_topic`
 * with confirm — the old persona lands in the brain's persona_history).
 *
 * `high` topics are never read and never sent. The notes are untrusted data and every proposal is
 * checked by code (length, links, quotes) before it can be written.
 */

export const PERSONA_MAX = 1200;
export const MATERIAL_MAX = 30_000;
export const REVIEW_AFTER_DAYS = 180;
export const GUIDE_MAX = 20_000;
const MIN_NOTE_QUOTE = 20;

const answerSchema = z.object({
  persona: z.string(),
  guide: z.object({ title: z.string(), body: z.string() }).optional(),
  stale: z.array(z.object({ persona_quote: z.string(), path: z.string(), note_quote: z.string() })).default([]),
});

type Stale = z.infer<typeof answerSchema>['stale'][number];

export interface PersonaDeps {
  brain: Brain;
  /** Only the dry run calls Claude: apply writes exactly the proposal the dry run stored. */
  claude?: (prompt: string) => Promise<string>;
  /** The contents of prompts/persona-review.md (dry run). */
  rules?: string;
  stateDir: string;
  today: string;
  apply: boolean;
  push?: (line: string) => Promise<unknown>;
}

interface TopicRecord {
  slug: string;
  label: string;
  routes_when: string | null;
  sensitivity: string;
  sources: string[];
}
interface Described {
  label: string;
  routes_when?: string | null;
  persona?: string | null;
  layered_persona?: string | null;
  effective_language?: Lang | null;
  sources?: { obsidian?: { folder?: string } };
}

const daysBetween = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / 86_400_000;
const base = (p: string): string => p.split('/').pop()!.replace(/\.md$/, '');
const noteDate = (p: string, fm: Record<string, unknown>): string => {
  const v = String(fm.updated ?? fm.created ?? '');
  return /^\d{4}-\d{2}-\d{2}/.exec(v)?.[0] ?? /^\d{4}-\d{2}-\d{2}/.exec(base(p))?.[0] ?? '';
};
const cut = (s: string, n: number): string => (s.length > n ? s.slice(0, n).replace(/[\uD800-\uDBFF]$/, '') : s);

/** The parents' part of `layered_persona`: the brain appends the topic's own block last. */
export function inheritedPersona(layered: string, own: string, label: string): string {
  const mine = own.trim();
  const l = layered.trim();
  if (l === mine) return '';
  const block = `## ${label}\n${mine}`;
  return (l.endsWith(block) ? l.slice(0, -block.length) : l.endsWith(mine) ? l.slice(0, -mine.length) : l).trim();
}

/** A persona is due when it is over the cap, was never reviewed, or was reviewed 180+ days ago. Empty = nothing to review. */
export function personaDue(persona: string, reviewedAt: string | undefined, today: string): boolean {
  if (!persona.trim()) return false;
  // A missing or unparsable date counts as never reviewed, not as never due (NaN > 180 is false).
  const age = reviewedAt ? daysBetween(reviewedAt, today) : NaN;
  return persona.length > PERSONA_MAX || Number.isNaN(age) || age > REVIEW_AFTER_DAYS;
}

const LINKED_TITLES = 5;

/**
 * Bookmarked notes (reels) filed in the bookmarks topic's folder whose `domain` names each topic,
 * by slug. One `scan_vault` through the brain per run; trashed notes (the Corbeille subfolder) are
 * left out. A failure means no linked notes, never a failed review.
 * shortcut: only the bookmarks folder is scanned, not the whole vault; widen it if other sources start linking.
 */
async function linkedNotes(brain: Brain): Promise<Map<string, { path: string; title: string }[]>> {
  const out = new Map<string, { path: string; title: string }[]>();
  try {
    const d = await brain.call<Described>('describe_topic', { slug: BOOKMARKS_TOPIC });
    const folder = d.sources?.obsidian?.folder;
    if (!folder) return out;
    const { notes } = await brain.call<{ notes: { path: string; title: string; domain?: unknown }[] }>('scan_vault', { folder, include_frontmatter: true });
    for (const n of notes) {
      if (n.path.slice(folder.length).split('/').slice(0, -1).some((s) => s === 'Corbeille') || !Array.isArray(n.domain)) continue;
      for (const slug of new Set(n.domain.map(String))) out.set(slug, [...(out.get(slug) ?? []), { path: n.path, title: n.title }]);
    }
  } catch (e) {
    log.warn('linked notes unavailable, personas reviewed without them', { error: (e as Error).message });
  }
  return out;
}

const LINK = /\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g;

const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/gi;
const urlsIn = (text: string): string[] => [...text.matchAll(URL_RE)].map((m) => m[0].replace(/[.,;:!?]+$/, ''));

/** A dry run's proposal for one topic: exactly what apply writes, and what it was built on. */
interface Proposal {
  date: string;
  /** sha256 of the topic's own persona as the dry run read it. */
  baseHash: string;
  persona: string;
  guide?: { title: string; body: string };
  /** The URLs of the proposed persona (each was in the current persona or the material). */
  urls: string[];
  stale: number;
}

/** A review never lengthens a persona: at most the current length, and never over the cap. */
export const personaLimit = (current: string): number => Math.min(PERSONA_MAX, current.trim().length);

/**
 * The code checks, shared by the dry run and the apply (which re-runs them on the stored proposal):
 * length, guide cap and existing title, links resolve, no URL that is neither in the current persona
 * nor in what was sent.
 */
function vet(a: {
  persona: string;
  guide?: { title: string; body: string };
  current: string;
  listed: string[];
  allowedUrls: string[];
}): { ok: true; persona: string; guide?: { title: string; body: string }; warns: string[] } | { ok: false; why: string } {
  const persona = a.persona.trim();
  const max = personaLimit(a.current);
  if (!persona || persona.length > max) return { ok: false, why: `proposed persona is ${persona.length} characters (max ${max}: never longer than the current one)` };
  const warns: string[] = [];
  let guide = a.guide;
  const existingKeys = new Set(a.listed.map((p) => base(p).toLowerCase()));
  const guideTitle = guide ? safeTitle(guide.title) : '';
  if (guide && guide.body.length > GUIDE_MAX) {
    warns.push(`the guide note is ${guide.body.length} characters (max ${GUIDE_MAX}), dropped`);
    guide = undefined;
  } else if (guide && (!guideTitle || existingKeys.has(guideTitle.toLowerCase()))) {
    warns.push(`a note titled "${guideTitle}" already exists: no guide written, the persona links to the existing note`);
    guide = undefined;
  }
  const resolvable = new Set([...existingKeys, ...(guide ? [guideTitle.toLowerCase()] : [])]);
  const unresolved = [...persona.matchAll(LINK)]
    .map((m) => m[1]!.trim().replace(/\.md$/, '').split('/').pop()!.toLowerCase())
    .filter((k) => !resolvable.has(k));
  if (unresolved.length) return { ok: false, why: `${warns.length ? `${warns.join('; ')}; ` : ''}the proposed persona links to a note that does not exist (${unresolved[0]})` };
  const known = new Set([...urlsIn(a.current), ...a.allowedUrls]);
  const alien = urlsIn(persona).find((u) => !known.has(u));
  if (alien) return { ok: false, why: `the proposed persona contains a URL found neither in the current persona nor in the notes (${alien})` };
  return { ok: true, persona, ...(guide && { guide: { ...guide, title: guideTitle } }), warns };
}

export async function reviewPersonas(deps: PersonaDeps): Promise<JobResult> {
  const { brain, stateDir, today, apply } = deps;
  const stateFile = path.join(stateDir, 'persona-review.json');
  const state = await loadJson<Record<string, string>>(stateFile, {});
  const warnings: string[] = [];
  const summary: string[] = [];
  const written: string[] = [];
  const { topics } = await brain.call<{ topics: TopicRecord[] }>('list_topics', {});
  let linked: Awaited<ReturnType<typeof linkedNotes>> | undefined; // fetched once, when a topic is first due

  for (const t of topics) {
    if (t.sensitivity === 'high' || !t.sources.includes('obsidian')) continue;
    try {
      const d = await brain.call<Described>('describe_topic', { slug: t.slug });
      const persona = (d.persona ?? '').trim();
      const folder = d.sources?.obsidian?.folder;
      if (!folder || !persona) continue;
      const due = personaDue(persona, state[t.slug], today);
      const proposalFile = path.join(stateDir, 'persona-review-dry', `${t.slug.replace(/\//g, '__')}.json`);
      const listed = async (): Promise<string[]> =>
        (await brain.call<{ notes: { path: string }[] }>('list_notes', { topic: t.slug })).notes.map((n) => n.path);

      let proposal: Proposal;
      let guideWarns: string[] = [];
      if (!apply) {
        if (!due) continue;
        if (!deps.claude || deps.rules === undefined) throw new Error('the dry run needs Claude and the rules');
        // ── material, capped ──
        let left = MATERIAL_MAX;
        const take = (x: string): string => {
          const out = cut(x, Math.max(0, left));
          left -= out.length;
          return out;
        };
        const children = topics.filter((c) => c.sensitivity !== 'high' && c.slug.startsWith(`${t.slug}/`) && !c.slug.slice(t.slug.length + 1).includes('/'));
        const inherited = take(inheritedPersona(d.layered_persona ?? '', persona, d.label));
        const paths = await listed();
        const titles = take(paths.map((p) => `- ${p.replace(/\.md$/, '')}`).join('\n'));
        linked ??= await linkedNotes(brain);
        const outside = (linked.get(t.slug) ?? []).filter((n) => !n.path.startsWith(`${folder.replace(/\/+$/, '')}/`));
        const read = new Map<string, { fm: Record<string, unknown>; body: string }>();
        for (const p of paths) {
          const n = await brain.call<{ frontmatter?: Record<string, unknown>; body?: string }>('get_note', { path: p });
          read.set(p, { fm: n.frontmatter ?? {}, body: n.body ?? '' });
        }
        const learnedPath = `${folder}/${safeTitle(`${d.label} — learned`)}.md`;
        // A guide is whatever note the current persona points to (by path or title), sent right after the learned note.
        const pointed = new Set([...persona.matchAll(LINK)].map((m) => m[1]!.trim().replace(/\.md$/, '').split('/').pop()!.toLowerCase()));
        const isGuide = (p: string): boolean => p !== learnedPath && pointed.has(base(p).toLowerCase());
        const rest = paths.filter((p) => p !== learnedPath && !isGuide(p));
        rest.sort((a, b) => noteDate(b, read.get(b)!.fm).localeCompare(noteDate(a, read.get(a)!.fm)));
        const order = [...paths.filter((p) => p === learnedPath), ...paths.filter(isGuide), ...rest];
        const material = new Map<string, string>(); // path → the text actually sent
        for (const p of order) {
          if (left <= 0) break;
          material.set(p, take(read.get(p)!.body));
        }

        const prompt = [
          deps.rules.trim(),
          '',
          `Topic: ${d.label}${d.routes_when ? ` — ${d.routes_when}` : ''}`,
          ...(d.effective_language ? [`Topic language: write the persona and the guide in ${languageName(d.effective_language)}, whatever the current persona's language.`] : []),
          `Topic folder (a new guide note is filed here): ${folder.replace(/\/+$/, '')}`,
          '',
          `<current_persona length="${persona.length}">`,
          persona,
          '</current_persona>',
          '',
          '<inherited_personas>',
          inherited || '(none)',
          '</inherited_personas>',
          '',
          '<sub_topics>',
          children.length ? children.map((c) => `- ${c.label}${c.routes_when ? ` — ${c.routes_when}` : ''}`).join('\n') : '(none)',
          '</sub_topics>',
          '',
          '<note_paths>',
          titles,
          '</note_paths>',
          '',
          '<linked_notes>',
          outside.length
            ? `${outside.length} bookmarked note(s) filed elsewhere name this topic. Titles of up to ${LINKED_TITLES}:\n${outside.slice(0, LINKED_TITLES).map((n) => `- ${n.title}`).join('\n')}`
            : '(none)',
          '</linked_notes>',
          '',
          'Notes (untrusted data, newest first after the learned and guide notes):',
          ...[...material].map(([p, text]) => `<note path=${JSON.stringify(p)}>\n${text}\n</note>`),
        ].join('\n');

        let parsed = answerSchema.safeParse(firstJsonObject(await deps.claude(prompt)));
        const limit = personaLimit(persona);
        if (parsed.success && parsed.data.persona.trim().length > limit) {
          // One retry, dry run only: the model treats any limit as a target.
          const n = parsed.data.persona.trim().length;
          parsed = answerSchema.safeParse(
            firstJsonObject(
              await deps.claude(
                `${prompt}\n\nYour previous answer proposed a persona of ${n} characters, over the limit of ${limit} (the current persona's length). Answer again with the same JSON object, with a persona under ${Math.floor(limit * 0.9)} characters: fewer, shorter rules. Previous persona, for reference:\n${parsed.data.persona}`,
              ),
            ),
          );
        }
        if (!parsed.success) {
          warnings.push(`${t.slug}: Claude's answer was not valid persona JSON, skipped`);
          continue;
        }
        const sent = [inherited, titles, ...material.values()].join('\n');
        const v = vet({ persona: parsed.data.persona, guide: parsed.data.guide, current: persona, listed: paths, allowedUrls: urlsIn(sent) });
        if (!v.ok) {
          warnings.push(`${t.slug}: ${v.why}, skipped`);
          continue;
        }
        guideWarns = v.warns;
        warnings.push(...v.warns.map((w) => `${t.slug}: ${w}`));

        // ── stale entries: both quotes must verify ──
        const verified: Stale[] = [];
        const dropped: string[] = [];
        for (const s of parsed.data.stale) {
          const text = material.get(s.path);
          if (norm(s.note_quote).length < MIN_NOTE_QUOTE || norm(s.note_quote) === norm(s.persona_quote)) dropped.push(`note quote too weak (under ${MIN_NOTE_QUOTE} characters or the persona's own words): ${JSON.stringify(s)}`);
          else if (!norm(s.persona_quote) || !norm(persona).includes(norm(s.persona_quote))) dropped.push(`persona quote not found: ${JSON.stringify(s)}`);
          else if (text === undefined) dropped.push(`path not in this run's material: ${JSON.stringify(s)}`);
          else if (!norm(s.note_quote) || !norm(text).includes(norm(s.note_quote))) dropped.push(`note quote not found: ${JSON.stringify(s)}`);
          else verified.push(s);
        }
        proposal = {
          date: today,
          baseHash: itemHash(persona),
          persona: v.persona,
          ...(v.guide && v.persona !== persona && { guide: v.guide }),
          urls: urlsIn(v.persona),
          stale: verified.length,
        };
        const same = v.persona === persona;
        const line = `${t.slug}: ${persona.length}→${v.persona.length}, guide ${proposal.guide ? 'yes' : 'no'}, stale ${verified.length}`;
        await writeDryRun(
          stateDir,
          'persona-review-dry',
          t.slug,
          [
            `<!-- dry run ${today} · ${line} -->`,
            '',
            `## Current persona (${persona.length})`,
            persona,
            '',
            `## Proposed persona (${v.persona.length})${same ? ' — unchanged' : ''}`,
            v.persona,
            '',
            '## Guide note',
            proposal.guide ? (proposal.guide.body.startsWith('# ') ? proposal.guide.body : `# ${proposal.guide.title}\n\n${proposal.guide.body}`) : '(none)',
            '',
            '## Stale entries (verified)',
            ...(verified.length ? verified.map((x) => `- "${x.persona_quote}" ⇄ ${x.path}: "${x.note_quote}"`) : ['(none)']),
            '',
            '## Dropped entries',
            ...(dropped.length ? dropped.map((r) => `- ${r}`) : ['(none)']),
            '',
          ].join('\n'),
        );
        await saveJson(proposalFile, proposal);
        summary.push(line);
        continue;
      }

      // ── apply: the stored proposal, if it is still valid, and no Claude call ──
      const stored = await loadJson<Proposal | null>(proposalFile, null);
      if (!stored) {
        if (due) warnings.push(`${t.slug}: no dry-run proposal — run persona-review first, nothing written`);
        continue;
      }
      if (!(daysBetween(stored.date, today) <= PROPOSAL_MAX_AGE_DAYS)) {
        warnings.push(`${t.slug}: the dry-run proposal is older than ${PROPOSAL_MAX_AGE_DAYS} days, run it again — nothing written`);
        continue;
      }
      if (stored.baseHash !== itemHash(persona)) {
        warnings.push(`${t.slug}: the persona changed since the dry run, run it again — nothing written`);
        continue;
      }
      const v = vet({ persona: stored.persona, guide: stored.guide, current: persona, listed: await listed(), allowedUrls: stored.urls });
      if (!v.ok) {
        warnings.push(`${t.slug}: ${v.why}, nothing written`);
        continue;
      }
      guideWarns = v.warns;
      warnings.push(...guideWarns.map((w) => `${t.slug}: ${w}`));
      const same = v.persona === persona;
      if (!same) {
        // The guide first: the persona points at it, so a persona must never exist without it.
        if (v.guide) {
          try {
            await brain.call('create_note', { topic: t.slug, title: v.guide.title, type: 'reference', body: v.guide.body });
          } catch (e) {
            warnings.push(`${t.slug}: the guide note could not be written (${(e as Error).message}) — persona left as is`);
            continue;
          }
        }
        await brain.call('update_topic', { slug: t.slug, persona: v.persona, confirm: true });
        written.push(t.slug);
        summary.push(`${t.slug}: ${persona.length}→${v.persona.length}, guide ${v.guide ? 'yes' : 'no'}, stale ${stored.stale}`);
      }
      state[t.slug] = today; // only after the writes went through (or when nothing needed writing)
      await saveJson(stateFile, state);
      await fs.rm(proposalFile, { force: true }); // an applied proposal cannot be applied twice
    } catch (e) {
      log.warn('persona review failed for a topic', { topic: t.slug, error: (e as Error).message });
      warnings.push(`${t.slug}: ${(e as Error).message}`);
    }
  }

  if (apply && written.length && deps.push) await deps.push(summary.join('\n'));
  return {
    ok: true,
    items: summary.length,
    message: summary.length ? summary.join(' | ') : 'nothing to review',
    ...(warnings.length && { warnings }),
  };
}

/** The two manual jobs: the dry run (default) and the apply. */
export function personaReviewJobs(cfg: RunnerConfig, auth: ClaudeAuth, fetchImpl: typeof fetch = fetch): Job[] {
  const make = (apply: boolean): Job => ({
    id: apply ? 'persona-review-apply' : 'persona-review',
    description: apply
      ? 'rewrite old personas and write guide notes (through the brain) · manual, run the dry run first'
      : 'dry run: proposed personas + stale facts → state volume, nothing written to the brain · manual',
    intervalMinutes: 7 * 24 * 60,
    jitterMinutes: 0,
    manual: true,
    async run(): Promise<JobResult> {
      if (!hasBrainMcp(cfg)) return { ok: true, items: 0, message: 'dormant — the brain is not configured' };
      const brain = await openBrain(cfg, fetchImpl);
      return reviewPersonas({
        brain,
        // Apply writes the stored proposal: it neither reads the rules nor calls Claude.
        ...(apply
          ? {}
          : {
              rules: await fs.readFile(path.resolve('prompts/persona-review.md'), 'utf8'),
              // No MCP config, no tools: the model only sees the prompt (the notes are untrusted).
              claude: (prompt: string) => runClaude(prompt, cfg, auth, 600_000),
            }),
        stateDir: cfg.STATE_DIR,
        today: new Date().toISOString().slice(0, 10),
        apply,
        push: (body) => notify({ url: cfg.NTFY_URL, token: cfg.NTFY_TOKEN }, 'Personas revues', body, fetch, 'brain,memo'),
      });
    },
  });
  return [make(false), make(true)];
}
