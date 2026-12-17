/**
 * The learned note (consolidation stage E): one note per topic, one `###` section per observation so
 * the brain's chunker indexes one chunk each. Pure code: parse, render, and apply the LLM's operations.
 * The note is both data and prose, so the parser is strict about structure and tolerant of whitespace
 * and bullet style — a hand-edited note still parses, a garbled one throws `LearnedParseError`.
 */

export interface Evidence {
  /** Run date (YYYY-MM-DD) on which this line was added. */
  date: string;
  quote: string;
  /** Vault path of the cited note, with `.md`. */
  path: string;
}

export interface Observation {
  id: string;
  text: string;
  previous?: string;
  evidence: Evidence[];
  contradicted: Evidence[];
  reviewBy?: string;
}

export interface RetiredObservation {
  id: string;
  text: string;
  date: string;
}

export interface Learned {
  label: string;
  observations: Observation[];
  retired: RetiredObservation[];
}

export class LearnedParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LearnedParseError';
  }
}

export const MAX_QUOTE = 300;
export const MAX_TEXT = 400;
export const REVIEW_DAYS = 180;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Collapse whitespace and NFC-normalise: the form both sides of a quote check are compared in. */
export const norm = (s: string): string => s.normalize('NFC').replace(/\s+/g, ' ').trim();

/** A quote that can live on one evidence line: single line, ≤ 300 chars, no `"`, not empty. */
export function validQuote(q: string): boolean {
  return q.length > 0 && q.length <= MAX_QUOTE && !/["\r\n]/.test(q);
}

/** A real calendar day (`2026-02-30` and `2026-13-45` are not). */
export function validDay(d: string | undefined): d is string {
  if (!d || !DATE.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}

export function addDays(date: string, days: number): string {
  if (!validDay(date)) return date; // never throws on a bad value
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const dates = (o: Observation): string[] => o.evidence.map((e) => e.date).sort();
/** Distinct (path, quote) pairs. */
export const proofOf = (o: Observation): number => new Set(o.evidence.map((e) => `${e.path}\0${e.quote}`)).size;

// ── render ────────────────────────────────────────────────────────────────────

const link = (p: string): string => `[[${p.replace(/\.md$/, '')}]]`;
const evLine = (kind: string, e: Evidence): string => `- ${kind}: ${e.date} · "${e.quote}" — ${link(e.path)}`;

export function renderLearned(l: Learned): string {
  const out = [`# ${l.label} — learned`, '', '## Observations', ''];
  for (const o of l.observations) {
    const d = dates(o);
    const meta = [`proof: ${proofOf(o)}`, `first: ${d[0] ?? ''}`, `last: ${d[d.length - 1] ?? ''}`];
    if (o.reviewBy) meta.push(`review_by: ${o.reviewBy}`);
    out.push(`### ${o.id} — ${o.text}`, `- ${meta.join(' · ')}`);
    for (const e of o.evidence) out.push(evLine('evidence', e));
    if (o.previous) out.push(`- previous: ${o.previous}`);
    for (const e of o.contradicted) out.push(evLine('contradicted', e));
    out.push('');
  }
  out.push('## Retired', '');
  for (const r of l.retired) out.push(`### ${r.id} — ${r.text}`, `- retired: ${r.date} · no evidence left`, '');
  return out.join('\n').replace(/\n+$/, '\n');
}

// ── parse ─────────────────────────────────────────────────────────────────────

const H1 = /^#\s+(.+?)\s+[—–-]\s+learned\s*$/;
const H3 = /^###\s+(O\d+)\s+[—–-]\s+(.+?)\s*$/;
const EV = /^[-*]\s+(evidence|contradicted):\s*(\d{4}-\d{2}-\d{2})\s*·\s*"([^"]*)"\s*[—–-]\s*\[\[([^\]]+)\]\]\s*$/;

export function parseLearned(md: string): Learned {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let label = '';
  let section: 'none' | 'obs' | 'retired' = 'none';
  let sawObs = false;
  const observations: Observation[] = [];
  const retired: RetiredObservation[] = [];
  let cur: Observation | RetiredObservation | undefined;
  const ids = new Set<string>();
  const fail = (n: number, why: string): never => {
    throw new LearnedParseError(`line ${n + 1}: ${why}`);
  };

  lines.forEach((raw, n) => {
    const line = raw.trimEnd();
    if (!line.trim()) return;
    if (!label) {
      const m = H1.exec(line);
      if (!m) fail(n, 'expected "# <Label> — learned"');
      label = m![1]!;
      return;
    }
    if (/^##\s+observations\s*$/i.test(line)) {
      section = 'obs';
      sawObs = true;
      cur = undefined;
      return;
    }
    if (/^##\s+retired\s*$/i.test(line)) {
      section = 'retired';
      cur = undefined;
      return;
    }
    if (section === 'none') fail(n, 'text before "## Observations"');
    const h = H3.exec(line);
    if (h) {
      const [, id, text] = h as unknown as [string, string, string];
      if (ids.has(id)) fail(n, `duplicate id ${id}`);
      ids.add(id);
      if (section === 'obs') {
        cur = { id, text, evidence: [], contradicted: [] };
        observations.push(cur);
      } else {
        cur = { id, text, date: '' };
        retired.push(cur);
      }
      return;
    }
    if (!cur) fail(n, 'line outside an observation');
    const bullet = /^[-*]\s+(.*)$/.exec(line.trim());
    if (!bullet) fail(n, 'expected a "- key: value" line');
    const body = bullet![1]!;
    if (section === 'retired') {
      const r = /^retired:\s*(\d{4}-\d{2}-\d{2})\b/.exec(body);
      if (!r) fail(n, 'expected "- retired: <date> · …"');
      (cur as RetiredObservation).date = r![1]!;
      return;
    }
    const o = cur as Observation;
    const e = EV.exec(line.trim());
    if (e) {
      const ev: Evidence = { date: e[2]!, quote: e[3]!, path: `${e[4]!.trim().replace(/\.md$/, '')}.md` };
      (e[1] === 'evidence' ? o.evidence : o.contradicted).push(ev);
    } else if (/^proof:/.test(body)) {
      // proof / first / last are derived from the evidence lines; only review_by is state.
      const rb = /review_by:\s*(\d{4}-\d{2}-\d{2})/.exec(body);
      if (rb) o.reviewBy = rb[1];
    } else if (/^previous:/.test(body)) {
      o.previous = body.replace(/^previous:\s*/, '').trim() || undefined;
    } else fail(n, 'unrecognised line');
  });

  if (!label) throw new LearnedParseError('empty note');
  if (!sawObs) throw new LearnedParseError('no "## Observations" section');
  for (const r of retired) if (!DATE.test(r.date)) throw new LearnedParseError(`retired ${r.id} has no date`);
  return { label, observations, retired };
}

// ── operations ────────────────────────────────────────────────────────────────

export interface OpEvidence {
  path: string;
  quote: string;
}
export type Op =
  | { op: 'create'; text: string; evidence: OpEvidence[] }
  | { op: 'reinforce'; id: string; evidence: OpEvidence[] }
  | { op: 'refine'; id: string; text: string; evidence: OpEvidence[] }
  | { op: 'contradict'; id: string; evidence: OpEvidence[] };

export interface ApplyInput {
  today: string;
  /** This run's material: cited path → its text. A quote must be found here. */
  material: ReadonlyMap<string, string>;
  /** Source date (YYYY-MM-DD) of each material note; a path without one gets `today`. */
  dates?: ReadonlyMap<string, string>;
  /** Current text of notes cited by EXISTING evidence (undefined/absent = gone). */
  notes: ReadonlyMap<string, string | null>;
}

export interface ApplyResult {
  learned: Learned;
  accepted: Op[];
  dropped: { op: Op; reason: string }[];
  /** Existing evidence lines removed because the note or quote is gone. */
  evidenceRemoved: number;
  /** Evidence entries of kept operations that failed their check (the entry goes, the operation stays). */
  evidenceDropped: string[];
  counts: { created: number; refined: number; reinforced: number; contradicted: number; retired: number; dropped: number };
}

const clone = (l: Learned): Learned => structuredClone(l);

export function applyOps(before: Learned, ops: readonly Op[], input: ApplyInput): ApplyResult {
  const learned = clone(before);
  const { today, material, notes } = input;
  const counts = { created: 0, refined: 0, reinforced: 0, contradicted: 0, retired: 0, dropped: 0 };
  const accepted: Op[] = [];
  const dropped: ApplyResult['dropped'] = [];

  // 1. Existing evidence must still be in its note.
  let evidenceRemoved = 0;
  for (const o of learned.observations) {
    o.evidence = o.evidence.filter((e) => {
      const t = notes.get(e.path);
      const ok = typeof t === 'string' && norm(t).includes(norm(e.quote));
      if (!ok) evidenceRemoved++;
      return ok;
    });
  }

  // 2. The LLM's operations, each checked against this run's material.
  const normMaterial = new Map([...material].map(([p, t]) => [p, norm(t)]));
  const byId = new Map(learned.observations.map((o) => [o.id, o]));
  // Ids are max+1: deleting the highest observation by hand lets its id be reused (no tombstone) — accepted.
  let next = 1 + Math.max(0, ...[...learned.observations, ...learned.retired].map((o) => Number(o.id.slice(1))));
  const evidenceDropped: string[] = [];
  const createdBy = new Map<string, { obs: Observation; at: number }>();
  const check = (op: Op): { ok: true; ev: Evidence[] } | { ok: false; reason: string } => {
    if (op.op !== 'create' && !byId.has(op.id)) return { ok: false, reason: `unknown id ${op.id}` };
    if ((op.op === 'create' || op.op === 'refine') && !norm(op.text)) return { ok: false, reason: 'empty text' };
    // An operation stays when at least one evidence entry verifies; only the failing entries go.
    const ev: Evidence[] = [];
    for (const e of op.evidence) {
      const quote = norm(e.quote);
      const m = normMaterial.get(e.path);
      const why =
        /[[\]|]/.test(e.path) ? `path cannot be linked: ${e.path}`
        : m === undefined ? `path not in this run's material: ${e.path}`
        : !validQuote(quote) ? 'quote does not fit (single line, ≤ 300 chars, no ")'
        : !m.includes(quote) ? `quote not found in ${e.path}`
        : '';
      if (why) evidenceDropped.push(why);
      else ev.push({ date: ((d) => (validDay(d) ? d : today))(input.dates?.get(e.path)), quote, path: e.path });
    }
    return ev.length ? { ok: true, ev } : { ok: false, reason: 'no verified evidence' };
  };
  const addEvidence = (list: Evidence[], ev: Evidence[]): void => {
    for (const e of ev) if (!list.some((x) => x.path === e.path && x.quote === e.quote)) list.push(e);
  };
  // Cut by code point, never through a surrogate pair.
  const text1 = (t: string): string => Array.from(norm(t)).slice(0, MAX_TEXT).join('');

  for (const op of ops) {
    const c = check(op);
    if (!c.ok) {
      counts.dropped++;
      dropped.push({ op, reason: c.reason });
      continue;
    }
    if (op.op === 'create') {
      // Two creates citing the same (path, quote) say the same thing: fold the second into the first.
      const twin = c.ev.map((e) => createdBy.get(`${e.path}\0${e.quote}`)).find((x) => x);
      if (twin) {
        addEvidence(twin.obs.evidence, c.ev);
        const first = accepted[twin.at] as Extract<Op, { op: 'create' }>;
        accepted[twin.at] = { ...first, evidence: [...first.evidence, ...op.evidence] };
        counts.dropped++;
        dropped.push({ op, reason: 'duplicate' });
        continue;
      }
      accepted.push(op);
      const o: Observation = { id: `O${next++}`, text: text1(op.text), evidence: [], contradicted: [] };
      addEvidence(o.evidence, c.ev);
      for (const e of o.evidence) createdBy.set(`${e.path}\0${e.quote}`, { obs: o, at: accepted.length - 1 });
      learned.observations.push(o);
      byId.set(o.id, o);
      counts.created++;
      continue;
    }
    accepted.push(op);
    const o = byId.get(op.id)!;
    if (op.op === 'reinforce') {
      addEvidence(o.evidence, c.ev);
      counts.reinforced++;
    } else if (op.op === 'refine') {
      o.previous = o.text;
      o.text = text1(op.text);
      addEvidence(o.evidence, c.ev);
      counts.refined++;
    } else {
      addEvidence(o.contradicted, c.ev);
      o.reviewBy = today; // on the agenda; the note wins
      counts.contradicted++;
    }
  }

  // 3. No evidence left → Retired. Everyone else gets a review_by if the note had none.
  const kept: Observation[] = [];
  for (const o of learned.observations) {
    if (proofOf(o) === 0) {
      learned.retired.push({ id: o.id, text: o.text, date: today });
      counts.retired++;
      continue;
    }
    // last + 180, but never already past: old source notes would otherwise be due the day they are written.
    const last = dates(o).at(-1)!;
    const due = addDays(validDay(last) ? last : today, REVIEW_DAYS);
    o.reviewBy ??= due < today ? addDays(today, REVIEW_DAYS) : due;
    kept.push(o);
  }
  learned.observations = kept;
  return { learned, accepted, dropped, evidenceRemoved, evidenceDropped, counts };
}

// ── material ──────────────────────────────────────────────────────────────────

/** Headings whose section is feedback worth learning from. */
export const FEEDBACK_HEADING = /^(retours?|feedback|le[çc]ons?|lessons?)\b/i;

/**
 * The sections of a note body whose heading matches `FEEDBACK_HEADING` (a section runs to the next
 * heading of the same or higher level). Headings inside code fences are ignored.
 */
export function feedbackSections(body: string): string[] {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const heads: { at: number; level: number; title: string }[] = [];
  let fence: string | null = null;
  lines.forEach((line, at) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (f && f[0] === fence[0] && f.length >= fence.length && /^ {0,3}[`~]+\s*$/.test(line)) fence = null;
      return;
    }
    if (f) {
      fence = f;
      return;
    }
    const m = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (m) heads.push({ at, level: m[1]!.length, title: m[2]!.trim() });
  });
  const out: string[] = [];
  heads.forEach((h, i) => {
    if (!FEEDBACK_HEADING.test(h.title)) return;
    const end = heads.slice(i + 1).find((n) => n.level <= h.level)?.at ?? lines.length;
    const text = lines.slice(h.at + 1, end).join('\n').trim();
    if (text) out.push(text);
  });
  return out;
}
