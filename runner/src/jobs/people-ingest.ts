import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Job, JobResult } from './types.js';
import { loadJson, saveJson } from './types.js';
import { hasBrainMcp, runClaude } from '../claude.js';
import type { ClaudeAuth } from '../claude.js';
import { BrainToolError, openBrain } from '../brain-client.js';
import type { RunnerConfig } from '../config.js';
import { log } from '../log.js';
import { tagMatches } from '../shared/tags.js';
import { firstJsonObject, itemHash, PROPOSAL_MAX_AGE_DAYS, sourceDate, type Brain } from './memory-consolidate.js';

/**
 * Fills the profiles (one note per person or pet, in the folder of the `people` topic) from notes
 * already in the vault: two manual jobs, like veille-link. The dry run reads THROUGH THE BRAIN, asks
 * Claude (no tools) for dated facts about the known profiles and about people not yet profiled, checks
 * every answer in code (quotes are verbatim) and writes proposals to STATE_DIR; the apply never calls
 * Claude, it sends each fact to the brain's `remember_about` (idempotent), with `create` for a person
 * the dry run proposed as a new profile. Someone named with no checked fact gets no profile: they stay
 * a listed candidate. Who is who is Claude's call, from what is known about each person: the code only
 * picks whom to show for a note (by name, alias or first name), checks the answer and falls back on the
 * name when Claude does not say. `high` topics are never read, so nothing from them reaches Claude.
 */

/** Slug of the topic holding the profiles — must match `src/brain/people.ts`. */
export const PEOPLE_TOPIC = 'people';
export const MAX_NOTES_PER_RUN = 150;
const TEXT_BUDGET = 20_000;
const MAX_PROMPT_BYTES = 100_000;
const MAX_FACTS_PER_NOTE = 10;
/** A shorter quote (one word, a name alone) would "support" any invented fact. */
const MIN_QUOTE = 8;
const KNOWN_LINES = 60;
const DRY_DIR = 'people-ingest-dry';
const STATE = 'people-ingest';

interface Profile { name: string; aliases: string[]; facts: string[] }
interface Seen { [path: string]: { hash: string; names: string[] } }
/**
 * Someone the notes name who has no profile. `apart`: Claude judged them a different person from the names
 * that resemble theirs, so the name alone never merges them.
 */
interface Candidate { name: string; kind: 'person' | 'pet'; notes: { path: string; quote: string }[]; apart?: boolean }
interface Candidates { [key: string]: Candidate }
interface Proposal {
  date: string;
  /** `create`: the profile does not exist yet, the apply makes it as that kind. */
  facts: { profile: string; fact: string; date: string; source: string; quote: string; create?: 'person' | 'pet' }[];
  read: { path: string; hash: string; names: string[] }[];
}
/** `key`: the text as `keyOf` gives it, for name matching. */
interface Pending { path: string; hash: string; date: string; text: string; key: string; profiles: Profile[] }

export interface PeopleDeps {
  brain: Brain;
  claude?: (prompt: string) => Promise<string>;
  rules?: string;
  stateDir: string;
  today: string;
  apply: boolean;
}

const answerSchema = z.object({ facts: z.array(z.unknown()).default([]), candidates: z.array(z.unknown()).default([]) });
const factSchema = z.object({ note: z.number(), profile: z.string(), fact: z.string(), quote: z.string() });
const candSchema = z.object({ note: z.number(), name: z.string(), kind: z.enum(['person', 'pet']), quote: z.string(), same_as: z.string().nullish() });

const daysBetween = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / 86_400_000;
/** Same key as the brain's `nameKey`: accents, case and spacing do not matter. */
const keyOf = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const noExt = (p: string): string => p.replace(/\.md$/, '');
/** A frontmatter list, or its one-string form (`domain: health` marks a note as surely as `domain: [health]`). */
const strings = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string');
const keysOf = (p: Profile): string[] => [p.name, ...p.aliases].map(keyOf).filter((k) => [...k].length >= 2);
/** Name keys plus each one's first word: a note often gives a first name alone ("Léa" for "Léa Martin"). */
const withFirst = (keys: string[]): string[] => [...new Set(keys.flatMap((k) => [k, k.split(' ')[0]!]))].filter((k) => [...k].length >= 2);
const termsOf = (p: Profile): string[] => withFirst(keysOf(p));
/** Two name keys resemble each other when one is the leading words of the other ("lea" and "lea martin"). */
const same = (a: string, b: string): boolean => a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
/** Who a name is: a profile, or a candidate (by key). */
type Who = { profile: Profile; cand?: undefined } | { cand: string; profile?: undefined };

/** Whole-word, accent- and case-insensitive: one of the terms (name or alias keys) occurs in the (already normalised) text. */
function mentions(textKey: string, terms: string[]): boolean {
  return terms.length > 0 && new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.map(escapeRe).join('|')})(?![\\p{L}\\p{N}])`, 'u').test(textKey);
}

function cut(s: string, n: number): string {
  return s.length > n ? s.slice(0, n).replace(/[\uD800-\uDBFF]$/, '') : s;
}

type Note = { frontmatter?: Record<string, unknown>; body?: string };

export async function ingestPeople(deps: PeopleDeps): Promise<JobResult> {
  const { brain, stateDir, today, apply } = deps;
  const dryDir = path.join(stateDir, DRY_DIR);
  const proposalFile = path.join(dryDir, 'proposals.json');
  const seenFile = path.join(stateDir, STATE, 'seen.json');

  if (apply) {
    const stored = await loadJson<Proposal | null>(proposalFile, null);
    if (!stored) return { ok: true, items: 0, message: 'no dry-run proposals — run people-ingest first, nothing written' };
    if (!(daysBetween(stored.date, today) <= PROPOSAL_MAX_AGE_DAYS)) {
      return { ok: true, items: 0, message: `the dry-run proposals are older than ${PROPOSAL_MAX_AGE_DAYS} days, run people-ingest again — nothing written` };
    }
    const warnings: string[] = [];
    const profiles = new Set<string>();
    const refused = new Set<string>();
    let added = 0;
    let already = 0;
    let created = 0;
    for (const f of stored.facts) {
      try {
        // `create` on every fact of a new profile: the first one makes it, the brain then finds it for the others.
        const r = await brain.call<{ added?: boolean; created?: boolean }>('remember_about', {
          name: f.profile,
          fact: f.fact,
          date: f.date,
          source: f.source,
          ...(f.create && { create: true, kind: f.create }),
        });
        if (r.created) created++;
        if (r.added) {
          added++;
          profiles.add(f.profile);
        } else already++;
      } catch (e) {
        if (!(e instanceof BrainToolError)) throw e; // brain unreachable: keep the proposal, running again is safe
        refused.add(f.source);
        warnings.push(`${f.profile}: refused (${e.code})`);
      }
    }
    const seen = await loadJson<Seen>(seenFile, {});
    // A note with a refused fact stays unseen: the next dry run reads it again once the cause is fixed.
    for (const r of stored.read) if (!refused.has(r.path)) seen[r.path] = { hash: r.hash, names: r.names };
    await saveJson(seenFile, seen);
    await fs.rm(proposalFile, { force: true }); // an applied proposal cannot be applied twice
    return {
      ok: true,
      items: added,
      message: `${added} fact(s) written to ${profiles.size} profile(s)${created ? ` (${created} new)` : ''}, ${already} already there`,
      ...(warnings.length && { warnings }),
    };
  }

  if (!deps.claude || deps.rules === undefined) throw new Error('the dry run needs Claude and the rules');
  const warnings: string[] = [];
  const { topics } = await brain.call<{ topics: { slug: string; sensitivity: string; sources: string[] }[] }>('list_topics', {});
  const people = topics.find((t) => t.slug === PEOPLE_TOPIC);
  if (!people) return { ok: true, items: 0, message: `no "${PEOPLE_TOPIC}" topic — create it first, nothing to do` };
  if (people.sensitivity === 'high') return { ok: true, items: 0, message: `the "${PEOPLE_TOPIC}" topic is high-sensitivity: its profiles never go to Claude, nothing to do` };

  // High = itself or an ancestor is high (sensitivity is inherited down the slug path).
  const highSlugs = topics.filter((t) => t.sensitivity === 'high').map((t) => t.slug);
  const isHigh = (slug: string): boolean => highSlugs.some((h) => slug === h || slug.startsWith(`${h}/`));
  const highTopics = topics.filter((t) => isHigh(t.slug));
  const marks: { folder?: string; tag?: string }[] = [];
  for (const t of highTopics) {
    const d = await brain.call<{ sources?: { obsidian?: { folder?: string; tag?: string } } }>('describe_topic', { slug: t.slug });
    const o = d.sources?.obsidian;
    if (o?.folder || o?.tag) marks.push({ ...(o.folder && { folder: o.folder }), ...(o.tag && { tag: o.tag }) });
  }
  const highNote = (p: string, fm: Record<string, unknown>): boolean =>
    strings(fm.domain).some((d) => isHigh(d.trim())) ||
    marks.some((m) => (m.tag && strings(fm.tags).some((t) => tagMatches(m.tag!, t))) || (m.folder && p.toLowerCase().startsWith(`${m.folder.replace(/\/+$/, '').toLowerCase()}/`)));

  // Roster.
  const roster: Profile[] = [];
  const rosterPaths = new Set<string>();
  for (const n of (await brain.call<{ notes: { path: string }[] }>('list_notes', { topic: PEOPLE_TOPIC })).notes) {
    rosterPaths.add(n.path);
    let note: Note;
    try {
      note = await brain.call<Note>('get_note', { path: n.path });
    } catch (e) {
      warnings.push(`${n.path}: ${(e as Error).message}`);
      continue;
    }
    if (note.frontmatter?.type !== 'profile') continue; // a learned note, a lesson or a guide in that folder is no one
    if (highNote(n.path, note.frontmatter)) continue; // a profile marked high: its facts never go to Claude
    roster.push({
      name: n.path.split('/').pop()!.replace(/\.md$/, ''),
      aliases: strings(note.frontmatter?.aliases),
      facts: (note.body ?? '').split('\n').map((l) => l.trimEnd()).filter((l) => /^- \d{4}-\d{2}-\d{2} — /.test(l)),
    });
  }
  /** Every profile name, alias and first name, so one added later sends old notes again. */
  const rosterTerms = roster.flatMap(termsOf);

  const candFile = path.join(stateDir, STATE, 'candidates.json');
  // No prototype: a candidate may be called "constructor".
  const candidates: Candidates = Object.assign(Object.create(null), await loadJson<Candidates>(candFile, {}));
  const proposal: Proposal = { date: today, facts: [], read: [] };
  /** Names given up during this run (one person under two names): the old key leads to who they are now. */
  const alias = new Map<string, Who>();
  /** Makes two candidates one, under `into`'s name; what was proposed for `from` follows. */
  const fold = (from: string, into: string): void => {
    const a = candidates[from];
    const b = candidates[into];
    if (!a || !b || a === b) return;
    for (const n of a.notes) if (!b.notes.some((x) => x.path === n.path)) b.notes.push(n);
    for (const x of proposal.facts) if (x.create && x.profile === a.name) x.profile = b.name;
    delete candidates[from];
    alias.set(from, { cand: into });
  };
  // What is left of runs that had the name alone to go by, or a profile made by hand since: a candidate whose
  // name fits a profile, or one fuller candidate, is that person. Never one Claude judged apart: only a
  // profile under their exact name ends that.
  for (const k of Object.keys(candidates)) {
    const apart = candidates[k]!.apart;
    if (roster.some((r) => keysOf(r).some((x) => (apart ? x === k : same(k, x))))) delete candidates[k];
  }
  // Longest first, so a chain folds in one pass; a first name that fits two fuller names is left alone.
  for (const k of Object.keys(candidates).sort((a, b) => b.length - a.length)) {
    if (candidates[k]!.apart) continue;
    const fuller = Object.keys(candidates).filter((x) => x.startsWith(`${k} `) && !candidates[x]!.apart);
    if (fuller.length === 1) fold(k, fuller[0]!);
  }
  /** What a note is recorded as checked against: the profiles and the people noticed so far. */
  const known = (): string[] => [...new Set([...rosterTerms, ...withFirst(Object.keys(candidates))])];
  /** The profile or candidate that has exactly this name, or had it earlier in this run. */
  const exact = (k: string): Who | undefined => {
    const profile = roster.find((r) => keysOf(r).includes(k));
    if (profile) return { profile };
    if (candidates[k]) return { cand: k };
    const now = alias.get(k);
    return now && (now.profile ? now : exact(now.cand));
  };
  /**
   * Who a name is when Claude did not say: the one known person it fits (the same name, a fuller or a
   * shorter one), `'several'` when it fits more than one, undefined for someone new.
   */
  const who = (k: string): Who | 'several' | undefined => {
    const found = exact(k);
    if (found) return found;
    const near: Who[] = [
      ...roster.filter((r) => keysOf(r).some((x) => same(k, x))).map((profile) => ({ profile })),
      ...Object.keys(candidates).filter((x) => same(k, x)).map((cand) => ({ cand })),
    ];
    return near.length > 1 ? 'several' : near[0];
  };

  // Notes to read.
  const paths = new Set<string>();
  for (const t of topics) {
    if (t.sensitivity !== 'normal' || isHigh(t.slug) || !t.sources.includes('obsidian')) continue;
    if (t.slug === PEOPLE_TOPIC || t.slug.startsWith(`${PEOPLE_TOPIC}/`)) continue;
    try {
      for (const n of (await brain.call<{ notes: { path: string }[] }>('list_notes', { topic: t.slug })).notes) {
        if (!rosterPaths.has(n.path)) paths.add(n.path);
      }
    } catch (e) {
      if (!(e instanceof BrainToolError)) throw e;
      warnings.push(`${t.slug}: ${e.message}`); // a topic routed by tag alone has no folder to list
    }
  }
  const seen = await loadJson<Seen>(seenFile, {});
  const pending: Pending[] = [];
  for (const p of [...paths].sort()) {
    try {
      const note = await brain.call<Note>('get_note', { path: p });
      const fm = note.frontmatter ?? {};
      if (fm.type === 'reel' || fm.type === 'report' || fm.type === 'profile' || fm.type === 'lesson' || fm.source === 'memory' || fm.trashed_at || highNote(p, fm)) continue;
      const body = note.body ?? '';
      const hash = itemHash(body);
      // shortcut: a note is cut to the text budget (its tail is neither matched nor read), upgrade by splitting it into parts if tails matter.
      const text = cut(body, TEXT_BUDGET);
      const textKey = keyOf(text);
      const prior = seen[p];
      const fresh = !prior || prior.hash !== hash;
      // An unchanged note is only looked at for the names it was never checked against: a new profile,
      // alias or first name, or someone noticed since in another note.
      const old = fresh ? [] : prior.names;
      const unchecked = (keys: string[]): string[] => keys.filter((k) => !old.includes(k));
      const hit = roster.filter((r) => mentions(textKey, unchecked(termsOf(r))));
      if (!fresh && hit.length === 0 && !mentions(textKey, unchecked(withFirst(Object.keys(candidates))))) {
        seen[p] = { hash, names: known() }; // nothing new to look for in an unchanged note
        continue;
      }
      pending.push({ path: p, hash, date: sourceDate(p, fm) ?? today, text, key: textKey, profiles: hit });
    } catch (e) {
      warnings.push(`${p}: ${(e as Error).message}`);
    }
  }
  const batchNotes = pending.slice(0, MAX_NOTES_PER_RUN);
  const left = pending.length - batchNotes.length;

  const render = (batch: Pending[], keep: number): string => {
    const shown = new Map<string, Profile>();
    for (const n of batch) for (const p of n.profiles) shown.set(keyOf(p.name), p);
    // People without a profile whose name, or first name, these notes use, with what is known about them:
    // Claude decides from it whether a note speaks of them or of someone else. The facts are those this run
    // has already proposed (earlier batches), so Claude may skip them; what an earlier, unapplied run found is
    // never shown, or Claude would skip it too and it would leave the proposal. The quotes are from other notes.
    const all = batch.map((n) => n.key).join('\n');
    const here = new Set(batch.map((n) => n.path));
    const noticed = Object.entries(candidates)
      .filter(([k]) => mentions(all, withFirst([k])))
      .map(([, c]) =>
        [
          `## ${c.name}`,
          ...(keep
            ? [
                ...proposal.facts.filter((x) => x.create && x.profile === c.name).slice(-keep).map((x) => `- ${x.fact}`),
                ...c.notes.filter((x) => x.quote && !here.has(x.path)).map((x) => `> "${x.quote}"`),
              ]
            : []),
        ].join('\n'),
      );
    return [
      deps.rules!.trim(),
      '',
      '<profiles>',
      ...[...shown.values()].map((p) =>
        [`## ${p.name}${p.aliases.length ? ` (aliases: ${p.aliases.join(', ')})` : ''}`, ...(keep ? p.facts.slice(-keep) : [])].join('\n'),
      ),
      '</profiles>',
      '',
      '<noticed>',
      ...noticed,
      '</noticed>',
      '',
      '<notes>',
      ...batch.map((n, i) => `<note number=${i + 1} path=${JSON.stringify(n.path)} date=${n.date} profiles=${JSON.stringify(n.profiles.map((p) => p.name))}>\n${n.text}\n</note>`),
      '</notes>',
    ].join('\n');
  };

  for (let i = 0; i < batchNotes.length; ) {
    const batch: Pending[] = [];
    let size = 0;
    while (i < batchNotes.length && (batch.length === 0 || size + batchNotes[i]!.text.length <= TEXT_BUDGET)) {
      size += batchNotes[i]!.text.length;
      batch.push(batchNotes[i++]!);
    }
    // The prompt is one argv entry: shed the known facts (never the notes) until it fits.
    let prompt = render(batch, KNOWN_LINES);
    for (let keep = KNOWN_LINES; Buffer.byteLength(prompt) > MAX_PROMPT_BYTES && keep > 0; ) prompt = render(batch, (keep = Math.floor(keep / 2)));
    let answer: z.infer<typeof answerSchema>;
    try {
      const parsed = answerSchema.safeParse(firstJsonObject(await deps.claude(prompt)));
      if (!parsed.success) throw new Error("Claude's answer was not valid JSON");
      answer = parsed.data;
    } catch (e) {
      log.warn('people-ingest batch failed', { notes: batch.length, error: (e as Error).message });
      warnings.push(`batch of ${batch.length} note(s) (from ${batch[0]!.path}): ${(e as Error).message}, retried next run`);
      continue;
    }

    let dropped = 0;
    const perNote = new Map<number, number>();
    const quoted = (n: Pending | undefined, q: string): n is Pending => !!n && q.length >= MIN_QUOTE && q.length <= 300 && !q.includes('\n') && n.text.includes(q);
    for (const raw of answer.candidates) {
      const c = candSchema.safeParse(raw);
      const n = c.success ? batch[c.data.note - 1] : undefined;
      const name = c.success ? oneLine(c.data.name) : '';
      const k = keyOf(name);
      // The quote must name the candidate: a name that is not in the note is an invention.
      if (!c.success || !quoted(n, c.data.quote) || [...name].length < 2 || name.length > 80 || !mentions(keyOf(c.data.quote), [k])) {
        dropped++;
        continue;
      }
      // Who they are is Claude's call, made from what is known about each person: `same_as` names someone
      // known, "none" says a different person. Without it the name decides.
      const said = keyOf(c.data.same_as ?? '');
      const apart = said === 'none';
      let key = k;
      if (apart) {
        // A different person needs a different name: a profile already has exactly this one.
        if (exact(k)?.profile) {
          dropped++;
          continue;
        }
      } else {
        const w = said ? exact(said) : who(k);
        // `same_as` names nobody known; or the name fits several people, or a profile, and Claude did not say who.
        if (w === 'several' || (said ? !w : w?.profile)) {
          dropped++;
          continue;
        }
        if (w?.profile) {
          // Noticed earlier as someone new, and they are that profile: what was proposed for them goes to it.
          const was = candidates[k];
          if (was) {
            for (const x of proposal.facts) {
              if (x.create && x.profile === was.name) {
                x.profile = w.profile.name;
                delete x.create;
              }
            }
            delete candidates[k];
            alias.set(k, w);
          }
          continue;
        }
        if (w && w.cand !== k) {
          // One person under two names: the fuller one is kept, else the one noticed first.
          if (k.startsWith(`${w.cand} `)) {
            candidates[k] ??= { name, kind: c.data.kind, notes: [] };
            fold(w.cand, k);
          } else {
            fold(k, w.cand);
            key = w.cand;
          }
        }
      }
      const entry = (candidates[key] ??= { name, kind: c.data.kind, notes: [] });
      if (apart) entry.apart = true;
      if (!entry.notes.some((x) => x.path === n!.path)) entry.notes.push({ path: n!.path, quote: entry.notes.length < 3 ? c.data.quote : '' });
    }
    for (const raw of answer.facts) {
      const f = factSchema.safeParse(raw);
      const n = f.success ? batch[f.data.note - 1] : undefined;
      const k = f.success ? keyOf(f.data.profile) : '';
      const w = n ? who(k) : undefined;
      const profile = w && w !== 'several' && w.profile && n!.profiles.includes(w.profile) ? w.profile : undefined;
      // No profile yet: someone noticed (in this run or an earlier one) whom this note names.
      const newcomer = w && w !== 'several' && w.cand !== undefined && mentions(n!.key, withFirst([w.cand])) ? candidates[w.cand] : undefined;
      const name = profile?.name ?? newcomer?.name;
      const fact = f.success ? oneLine(f.data.fact) : '';
      if (!f.success || !name || !quoted(n, f.data.quote) || !fact || fact.length > 500 || (perNote.get(f.data.note) ?? 0) >= MAX_FACTS_PER_NOTE) {
        dropped++;
        continue;
      }
      const link = `([[${noExt(n!.path)}]])`;
      const dup = profile?.facts.some((l) => l.endsWith(` — ${fact} ${link}`)) || proposal.facts.some((x) => x.profile === name && x.fact === fact && x.source === n!.path);
      if (dup) {
        dropped++;
        continue;
      }
      perNote.set(f.data.note, (perNote.get(f.data.note) ?? 0) + 1);
      proposal.facts.push({ profile: name, fact, date: n!.date, source: n!.path, quote: f.data.quote, ...(newcomer && { create: newcomer.kind }) });
    }
    if (dropped) warnings.push(`batch from ${batch[0]!.path}: ${dropped} item(s) dropped by the checks`);

    const names = known(); // this batch's own candidates included: its notes were read with them in mind
    batch.forEach((n, k) => {
      if (perNote.get(k + 1)) proposal.read.push({ path: n.path, hash: n.hash, names });
      else seen[n.path] = { hash: n.hash, names };
    });
  }

  await saveJson(seenFile, seen);
  await saveJson(candFile, candidates);
  await saveJson(proposalFile, proposal);

  const byProfile = new Map<string, Proposal['facts']>();
  for (const f of proposal.facts) byProfile.set(f.profile, [...(byProfile.get(f.profile) ?? []), f]);
  // shortcut: a profile deleted after the apply is proposed again when a later note gives a fact about that person, upgrade with an ignore list if that happens.
  const created = new Set(proposal.facts.filter((f) => f.create).map((f) => keyOf(f.profile)));
  const cands = Object.values(candidates)
    .filter((c) => !created.has(keyOf(c.name)))
    .sort((a, b) => b.notes.length - a.notes.length || a.name.localeCompare(b.name));
  await fs.writeFile(
    path.join(dryDir, 'proposals.md'),
    [
      `<!-- dry run ${today} -->`,
      `${proposal.facts.length} fact(s) for ${byProfile.size} profile(s) from ${batchNotes.length} note(s).`,
      'Who is who was decided from what the notes say about each person, not from the name alone: check that each profile below is one person. A nickname used alone in a note is not linked to its profile: add it to the `aliases` of that profile and run the dry run again, instead of applying.',
      '',
      ...[...byProfile].flatMap(([name, fs_]) => [`## ${name}${fs_[0]?.create ? ` (new profile, ${fs_[0].create})` : ''}`, ...fs_.flatMap((f) => [`- ${f.date} — ${f.fact}`, `  > "${f.quote}" — ${f.source}`]), '']),
      '## Candidates',
      'Named in the notes, with no lasting fact found: no profile is created for them. To make one anyway, ask an agent to call `remember_about` with `create: true`.',
      ...cands.map((c) => `- ${c.name} (${c.kind}), ${c.notes.length} note(s): "${c.notes[0]?.quote ?? ''}" — ${c.notes[0]?.path ?? ''}`),
      '',
      `${left} note(s) left for the next run.`,
      '',
    ].join('\n'),
    'utf8',
  );
  return {
    ok: true,
    items: proposal.facts.length,
    message:
      `${proposal.facts.length} fact(s) for ${byProfile.size} profile(s)${created.size ? ` (${created.size} new)` : ''}, ${cands.length} candidate(s)${left ? `, ${left} note(s) left for the next run` : ''}` +
      (proposal.facts.length ? ` — read ${DRY_DIR}/proposals.md, then run people-ingest-apply` : cands.length ? ` — candidates are listed in ${DRY_DIR}/proposals.md` : ''),
    notes: [`${DRY_DIR}/proposals.md`],
    ...(warnings.length && { warnings }),
  };
}

/** The two manual jobs: the dry run (default) and the apply. */
export function peopleIngestJobs(cfg: RunnerConfig, auth: ClaudeAuth, fetchImpl: typeof fetch = fetch): Job[] {
  const make = (apply: boolean): Job => ({
    id: apply ? 'people-ingest-apply' : 'people-ingest',
    description: apply
      ? 'write the proposed facts to the profiles and create the new ones (through the brain) · manual, run the dry run first'
      : 'dry run: facts about the people and pets of your notes, new profiles included → state volume, nothing written to the brain · manual',
    intervalMinutes: 7 * 24 * 60,
    jitterMinutes: 0,
    manual: true,
    async run(): Promise<JobResult> {
      if (!hasBrainMcp(cfg)) return { ok: true, items: 0, message: 'dormant — the brain is not configured' };
      const brain = await openBrain(cfg, fetchImpl);
      return ingestPeople({
        brain,
        ...(apply
          ? {}
          : {
              rules: await fs.readFile(path.resolve('prompts/people-ingest.md'), 'utf8'),
              claude: (prompt: string) => runClaude(prompt, cfg, auth, 600_000),
            }),
        stateDir: cfg.STATE_DIR,
        today: new Date().toISOString().slice(0, 10),
        apply,
      });
    },
  });
  return [make(false), make(true)];
}
