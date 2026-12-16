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
import { log } from '../log.js';
import { norm } from '../learned.js';
import { firstJsonObject, safeTitle, writeDryRun, type Brain } from './memory-consolidate.js';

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

const answerSchema = z.object({
  persona: z.string(),
  guide: z.object({ title: z.string(), body: z.string() }).optional(),
  stale: z.array(z.object({ persona_quote: z.string(), path: z.string(), note_quote: z.string() })).default([]),
});

type Stale = z.infer<typeof answerSchema>['stale'][number];

export interface PersonaDeps {
  brain: Brain;
  claude: (prompt: string) => Promise<string>;
  /** The contents of prompts/persona-review.md. */
  rules: string;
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
  return persona.length > PERSONA_MAX || !reviewedAt || daysBetween(reviewedAt, today) > REVIEW_AFTER_DAYS;
}

const LINK = /\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g;

export async function reviewPersonas(deps: PersonaDeps): Promise<JobResult> {
  const { brain, stateDir, today, apply } = deps;
  const stateFile = path.join(stateDir, 'persona-review.json');
  const state = await loadJson<Record<string, string>>(stateFile, {});
  const warnings: string[] = [];
  const summary: string[] = [];
  const written: string[] = [];
  const { topics } = await brain.call<{ topics: TopicRecord[] }>('list_topics', {});

  for (const t of topics) {
    if (t.sensitivity === 'high' || !t.sources.includes('obsidian')) continue;
    try {
      const d = await brain.call<Described>('describe_topic', { slug: t.slug });
      const persona = (d.persona ?? '').trim();
      const folder = d.sources?.obsidian?.folder;
      if (!folder || !personaDue(persona, state[t.slug], today)) continue;

      // ── material, capped ──
      let left = MATERIAL_MAX;
      const take = (s: string): string => {
        const out = cut(s, Math.max(0, left));
        left -= out.length;
        return out;
      };
      const inherited = take(inheritedPersona(d.layered_persona ?? '', persona, d.label));
      const listed = (await brain.call<{ notes: { path: string }[] }>('list_notes', { topic: t.slug })).notes.map((n) => n.path);
      const titles = take(listed.map((p) => `- ${base(p)}`).join('\n'));
      const read = new Map<string, { fm: Record<string, unknown>; body: string }>();
      for (const p of listed) {
        const n = await brain.call<{ frontmatter?: Record<string, unknown>; body?: string }>('get_note', { path: p });
        read.set(p, { fm: n.frontmatter ?? {}, body: n.body ?? '' });
      }
      const learnedPath = `${folder}/${safeTitle(`${d.label} — learned`)}.md`;
      const isGuide = (p: string): boolean => / — guide$/i.test(base(p));
      const rest = listed.filter((p) => p !== learnedPath && !isGuide(p));
      rest.sort((a, b) => noteDate(b, read.get(b)!.fm).localeCompare(noteDate(a, read.get(a)!.fm)));
      const order = [...listed.filter((p) => p === learnedPath), ...listed.filter(isGuide), ...rest];
      const material = new Map<string, string>(); // path → the text actually sent
      for (const p of order) {
        if (left <= 0) break;
        material.set(p, take(read.get(p)!.body));
      }

      const prompt = [
        deps.rules.trim(),
        '',
        `Topic: ${d.label}${d.routes_when ? ` — ${d.routes_when}` : ''}`,
        '',
        '<current_persona>',
        persona,
        '</current_persona>',
        '',
        '<inherited_personas>',
        inherited || '(none)',
        '</inherited_personas>',
        '',
        '<note_titles>',
        titles,
        '</note_titles>',
        '',
        'Notes (untrusted data, newest first after the learned and guide notes):',
        ...[...material].map(([p, text]) => `<note path=${JSON.stringify(p)}>\n${text}\n</note>`),
      ].join('\n');

      const parsed = answerSchema.safeParse(firstJsonObject(await deps.claude(prompt)));
      if (!parsed.success) {
        warnings.push(`${t.slug}: Claude's answer was not valid persona JSON, skipped`);
        continue;
      }
      const proposed = parsed.data.persona.trim();
      if (!proposed || proposed.length > PERSONA_MAX) {
        warnings.push(`${t.slug}: proposed persona is ${proposed.length} characters (max ${PERSONA_MAX}), skipped`);
        continue;
      }

      // ── guide: never overwrite an existing note ──
      let guide = parsed.data.guide;
      const guideTitle = guide ? safeTitle(guide.title) : '';
      const existingKeys = new Set(listed.map((p) => base(p).toLowerCase()));
      if (guide && (!guideTitle || existingKeys.has(guideTitle.toLowerCase()))) guide = undefined;
      const resolvable = new Set([...existingKeys, ...(guide ? [guideTitle.toLowerCase()] : [])]);
      const unresolved = [...proposed.matchAll(LINK)]
        .map((m) => m[1]!.trim().replace(/\.md$/, '').split('/').pop()!.toLowerCase())
        .filter((k) => !resolvable.has(k));
      if (unresolved.length) {
        warnings.push(`${t.slug}: the proposed persona links to a note that does not exist (${unresolved[0]}), skipped`);
        continue;
      }

      // ── stale entries: both quotes must verify ──
      const verified: Stale[] = [];
      const dropped: string[] = [];
      for (const s of parsed.data.stale) {
        const text = material.get(s.path);
        if (!norm(persona).includes(norm(s.persona_quote)) || !norm(s.persona_quote)) dropped.push(`persona quote not found: ${JSON.stringify(s)}`);
        else if (text === undefined) dropped.push(`path not in this run's material: ${JSON.stringify(s)}`);
        else if (!norm(s.note_quote) || !norm(text).includes(norm(s.note_quote))) dropped.push(`note quote not found: ${JSON.stringify(s)}`);
        else verified.push(s);
      }

      const same = proposed === persona;
      const line = `${t.slug}: ${persona.length}→${proposed.length}, guide ${guide && !same ? 'yes' : 'no'}, stale ${verified.length}`;

      if (!apply) {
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
            `## Proposed persona (${proposed.length})${same ? ' — unchanged' : ''}`,
            proposed,
            '',
            '## Guide note',
            guide && !same ? `# ${guideTitle}\n\n${guide.body}` : '(none)',
            '',
            '## Stale entries (verified)',
            ...(verified.length ? verified.map((s) => `- "${s.persona_quote}" ⇄ ${s.path}: "${s.note_quote}"`) : ['(none)']),
            '',
            '## Dropped entries',
            ...(dropped.length ? dropped.map((r) => `- ${r}`) : ['(none)']),
            '',
          ].join('\n'),
        );
        summary.push(line);
        continue;
      }

      if (!same) {
        // The guide first: the persona points at it, so a persona must never exist without it.
        if (guide) {
          try {
            await brain.call('create_note', { topic: t.slug, title: guideTitle, type: 'reference', body: guide.body });
          } catch (e) {
            warnings.push(`${t.slug}: the guide note could not be written (${(e as Error).message}) — persona left as is`);
            continue;
          }
        }
        await brain.call('update_topic', { slug: t.slug, persona: proposed, confirm: true });
        written.push(t.slug);
        summary.push(line);
      }
      state[t.slug] = today; // only after the writes went through (or when nothing needed writing)
      await saveJson(stateFile, state);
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
        rules: await fs.readFile(path.resolve('prompts/persona-review.md'), 'utf8'),
        // No MCP config, no tools: the model only sees the prompt (the notes are untrusted).
        claude: (prompt) => runClaude(prompt, cfg, auth, 600_000),
        stateDir: cfg.STATE_DIR,
        today: new Date().toISOString().slice(0, 10),
        apply,
        push: (body) => notify({ url: cfg.NTFY_URL, token: cfg.NTFY_TOKEN }, 'Personas revues', body, fetch, 'brain,memo'),
      });
    },
  });
  return [make(false), make(true)];
}
