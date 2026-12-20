import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

/**
 * Frontmatter conventions (TDD §8), enforced on every write so the rules can't be
 * forgotten. The old hand-maintained `Conventions.md` becomes server code here.
 */

export type NoteType = 'note' | 'reference' | 'idea' | 'log' | 'meta' | 'reel' | 'report' | 'lesson' | 'profile';

export interface Frontmatter {
  domain: string[];
  type: NoteType;
  status: string;
  created: string;
  'agent-generated': boolean;
  tags: string[];
  [key: string]: unknown;
}

export interface ParsedNote {
  frontmatter: Record<string, unknown>;
  body: string;
}

const FM_DELIM = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** Split a markdown document into frontmatter object + body. */
export function parseNote(markdown: string): ParsedNote {
  const match = markdown.match(FM_DELIM);
  if (!match) {
    return { frontmatter: {}, body: markdown };
  }
  const yaml = match[1] ?? '';
  let frontmatter: Record<string, unknown> = {};
  const parsed = parseYaml(yaml) as unknown;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    frontmatter = parsed as Record<string, unknown>;
  }
  const body = markdown.slice(match[0].length);
  return { frontmatter, body };
}

/** Serialize frontmatter + body back into a markdown document. */
export function serializeNote(frontmatter: Record<string, unknown>, body: string): string {
  const yaml = stringifyYaml(frontmatter).trimEnd();
  return `---\n${yaml}\n---\n\n${body.replace(/^\n+/, '')}`;
}

export interface BuildFrontmatterInput {
  domain: string[];
  type?: NoteType;
  status?: string;
  /** ISO date; injected by the caller (no clock access inside pure builder for testability) */
  created: string;
  tags?: string[];
  /** caller-supplied extra fields, merged last but never allowed to drop the required keys */
  extra?: Record<string, unknown>;
}

/** Build the canonical frontmatter applied to every agent write. */
export function buildFrontmatter(input: BuildFrontmatterInput): Frontmatter {
  const { extra = {}, ...rest } = input;
  return {
    ...extra,
    domain: rest.domain,
    type: rest.type ?? 'note',
    status: rest.status ?? 'active',
    created: rest.created,
    tags: rest.tags ?? [],
    'agent-generated': true,
  };
}

/** Wikilink target extractor: `[[Note]]`, `[[dir/Note|alias]]`, `[[Note#heading]]` → the target part. */
export const WIKILINK = /\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g;

/** Normalize a wikilink target or note path to a comparable key: drop `.md`, unify slashes, lowercase. */
export function linkKey(name: string): string {
  return name.normalize('NFC').trim().replace(/\.md$/i, '').replace(/\\/g, '/').toLowerCase();
}

// ── Agenda conventions ────────────────────────────────────────────────────────
// Reminders live IN notes (the note is the reference, no separate store): frontmatter
// `due:`/`remind:` (the whole note is the item) and unchecked Obsidian-Tasks lines
// `- [ ] text 📅 YYYY-MM-DD` (milestones inside a note). Extraction is pure so it is
// testable without network and reusable by any Readable-shaped source.

export interface ExtractedAgendaItem {
  kind: 'due' | 'remind' | 'task' | 'review';
  text: string;
  /** YYYY-MM-DD */
  date: string;
  /** optional HH:MM (local) — timed items get an individual delayed push on their day */
  time?: string;
}

const TASK_LINE = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/;
const TASK_DATE = /📅\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?/u;

/** Coerce a frontmatter date value (string or YAML-parsed Date) to {date, time?}. */
export function ymd(v: unknown): { date: string; time?: string } | undefined {
  // A YAML-parsed Date has been TZ-shifted already — keep the calendar date, drop the time.
  // Write times as plain strings (`remind: 2026-07-10 15:00`) to keep them local.
  if (v instanceof Date) return { date: v.toISOString().slice(0, 10) };
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/.exec(String(v ?? ''));
  if (!m?.[1]) return undefined;
  return { date: m[1], ...(m[2] ? { time: m[2] } : {}) };
}

/** `obsolete`/`archived` are retired; `archive` is the known misspelling, accepted on read everywhere. */
export function isRetiredStatus(status: unknown): boolean {
  const s = String(status ?? '').trim().toLowerCase();
  return s === 'archived' || s === 'archive' || s === 'obsolete';
}

/**
 * Should a reader distrust this note? Retired status, a `valid_until` before `today` (YYYY-MM-DD),
 * or a `superseded_by` pointer. Pure — the caller passes the date.
 */
export function isStale(frontmatter: Record<string, unknown>, today: string): boolean {
  if (isRetiredStatus(frontmatter.status)) return true;
  const until = ymd(frontmatter.valid_until);
  if (until && until.date < today) return true;
  const by = frontmatter.superseded_by;
  return Array.isArray(by) ? by.length > 0 : String(by ?? '').trim() !== '';
}

/**
 * Extract the agenda items of one note. A note with `status: done` or a retired status contributes
 * nothing; a checked box is a completed task. `text` is the task text, or the note title
 * for frontmatter items.
 */
export function extractAgendaItems(
  frontmatter: Record<string, unknown>,
  body: string,
  title: string,
): ExtractedAgendaItem[] {
  const status = String(frontmatter.status ?? '');
  if (/^(done|closed)$/i.test(status.trim()) || isRetiredStatus(status)) return [];

  const items: ExtractedAgendaItem[] = [];
  const due = ymd(frontmatter.due);
  if (due) items.push({ kind: 'due', text: title, ...due });
  const remind = ymd(frontmatter.remind);
  if (remind) items.push({ kind: 'remind', text: title, ...remind });
  const review = ymd(frontmatter.review_by);
  if (review) items.push({ kind: 'review', text: title, ...review });

  for (const line of body.split('\n')) {
    const task = TASK_LINE.exec(line);
    if (!task || task[1] !== ' ') continue; // checked box = done
    const m = TASK_DATE.exec(task[2] ?? '');
    if (!m?.[1]) continue; // undated task — not an agenda item
    items.push({
      kind: 'task',
      text: (task[2] ?? '').replace(TASK_DATE, '').trim(),
      date: m[1],
      ...(m[2] ? { time: m[2] } : {}),
    });
  }
  return items;
}

/**
 * Validate a frontmatter patch on update. `knownSlug` answers whether a domain
 * slug is a registered topic — writes whose `domain` slug is unknown are rejected.
 */
export function validateDomain(
  domain: unknown,
  knownSlug: (slug: string) => boolean,
): asserts domain is string[] {
  if (!Array.isArray(domain) || domain.length === 0) {
    throw new Error('Frontmatter `domain` must be a non-empty array of topic slugs');
  }
  for (const slug of domain) {
    if (typeof slug !== 'string' || !knownSlug(slug)) {
      throw new Error(`Unknown topic slug in domain: '${String(slug)}'`);
    }
  }
}

export interface OutlineEntry {
  level: number;
  heading: string;
  chars: number;
}

interface Section extends OutlineEntry {
  text: string;
}

/** ATX heading lines of a body (fenced code ignored). */
function findHeadings(lines: string[]): { at: number; level: number; heading: string }[] {
  const heads: { at: number; level: number; heading: string }[] = [];
  let fence: string | null = null;
  lines.forEach((line, at) => {
    if (fence) {
      // a closing fence carries no info string; an unclosed fence swallows the rest
      const c = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(line)?.[1];
      if (c && c[0] === fence[0] && c.length >= fence.length) fence = null;
      return;
    }
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (f) {
      fence = f;
      return;
    }
    const m = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t\r]*$/.exec(line);
    if (m) heads.push({ at, level: m[1]!.length, heading: m[2]!.trim() });
  });
  return heads;
}

/** Non-overlapping blocks: the text between consecutive headings (any level), each with its level. Level 0 = preamble. */
export function headingBlocks(body: string): { level: number; heading: string; text: string }[] {
  const lines = body.split('\n');
  const heads = findHeadings(lines);
  const cut = (from: number, to: number): string => lines.slice(from, to).join('\n').replace(/\r$/, '');
  const out: { level: number; heading: string; text: string }[] = [];
  const first = heads[0]?.at ?? lines.length;
  if (lines.slice(0, first).join('\n').trim()) out.push({ level: 0, heading: '', text: cut(0, first) });
  heads.forEach((h, i) => out.push({ level: h.level, heading: h.heading, text: cut(h.at, heads[i + 1]?.at ?? lines.length) }));
  return out;
}


/** Split a body at ATX headings (fences ignored). A section runs to the next heading of the same or higher level. Level 0 = preamble. */
function splitSections(body: string): Section[] {
  const lines = body.split('\n');
  const heads = findHeadings(lines);
  // chars overlap: a parent's size includes its children
  const mk = (level: number, heading: string, from: number, to: number): Section => {
    const text = lines.slice(from, to).join('\n').replace(/\r$/, ''); // a CRLF block must not end on a lone \r
    return { level, heading, chars: text.length, text };
  };
  const out: Section[] = [];
  const first = heads[0]?.at ?? lines.length;
  if (lines.slice(0, first).join('\n').trim()) out.push(mk(0, '', 0, first));
  heads.forEach((h, i) => {
    const next = heads.slice(i + 1).find((n) => n.level <= h.level);
    out.push(mk(h.level, h.heading, h.at, next?.at ?? lines.length));
  });
  return out;
}

export function noteOutline(body: string): OutlineEntry[] {
  return splitSections(body).map(({ level, heading, chars }) => ({
    level,
    heading,
    chars,
  }));
}

/** First section whose heading matches (case-insensitive; a leading `#`s prefix is accepted), or null. */
export function noteSection(body: string, heading: string): string | null {
  const want = heading
    .replace(/^\s*#+\s*/, '')
    .trim()
    .toLowerCase();
  if (!want) return null;
  const hit = splitSections(body).find((s) => s.level > 0 && s.heading.toLowerCase() === want);
  return hit ? hit.text : null;
}
