import { WIKILINK, linkKey, isRetiredStatus, ymd } from './conventions.js';
import { normalizeTag } from './tags.js';
import { isSafeVaultPath } from './security.js';

/**
 * Deterministic vault lint — pure counts + a bounded sample per category. No I/O, no clock
 * (`today` is passed in), no LLM. `vaultHealth` in core.ts feeds it; the weekly digest line and
 * the `/ui/api/health` view consume it.
 */

export interface LintNote {
  path: string;
  frontmatter: Record<string, unknown>;
  body: string;
}

export const LINT_KEYS = [
  'isolated',
  'dead_links',
  'duplicate_sources',
  'unknown_domain',
  'no_domain',
  'stray_tags',
  'singleton_tags',
  'noncanonical_status',
  'expired',
  'supersedes_unpaired',
  'lesson_malformed',
] as const;
export type LintKey = (typeof LINT_KEYS)[number];
export type LintCounts = Record<LintKey, number>;

export interface LintReport {
  notes: number;
  counts: LintCounts;
  /** ≤ SAMPLE_MAX entries per category (paths, or `path → target` / tag / `source: paths`). */
  samples: Record<LintKey, string[]>;
}

export const SAMPLE_MAX = 20;
/** `kind` values a `lesson` note may carry. */
export const LESSON_KINDS = new Set(['preference', 'correction', 'outcome']);
/** Canonical `status` values; `archive` is the known misspelling of `archived`. */
export const CANONICAL_STATUS = new Set(['active', 'done', 'closed', 'archived', 'obsolete']);

/** Strip fenced code blocks and inline code spans so wikilinks shown as code are not counted. */
function stripCode(body: string): string {
  let fence: string | null = null; // an unclosed fence swallows the rest
  const kept: string[] = [];
  for (const line of body.split('\n')) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (f && f[0] === fence[0] && f.length >= fence.length && /^ {0,3}[`~]+[ \t\r]*$/.test(line)) fence = null;
    } else if (f) fence = f;
    else kept.push(line.replace(/`[^`]*`/g, ''));
  }
  return kept.join('\n');
}

/** Attachments are not in the note walk: an UNRESOLVED link to one of these is not a dead note link. */
const ATTACHMENT = /\.(png|jpe?g|gif|webp|svg|pdf|mp[34]|m4a|mov|wav|docx?|xlsx?|pptx?|csv|zip|excalidraw|canvas)$/i;

/** Raw wikilink targets of a body, code blocks and spans excluded. */
function linkTargets(body: string): string[] {
  const out: string[] = [];
  for (const m of stripCode(body).matchAll(WIKILINK)) {
    const raw = (m[1] ?? '').split('^')[0]!.trim();
    if (raw) out.push(raw);
  }
  return out;
}

/** Targets named by a `supersedes`/`superseded_by` value: a path, a `[[link]]`, or a list of either. */
function refs(v: unknown): string[] {
  return (Array.isArray(v) ? v : [v])
    .map((x) => String(x ?? '').trim())
    .map((x) => /\[\[([^\]|#]+)/.exec(x)?.[1]?.trim() ?? x)
    .filter(Boolean);
}

export function lintVault(notes: LintNote[], topicSlugs: string[], today: string): LintReport {
  const counts = Object.fromEntries(LINT_KEYS.map((k) => [k, 0])) as LintCounts;
  const samples = Object.fromEntries(LINT_KEYS.map((k) => [k, [] as string[]])) as LintReport['samples'];
  const add = (k: LintKey, sample: string): void => {
    counts[k]++;
    if (samples[k].length < SAMPLE_MAX) samples[k].push(sample);
  };

  // Obsidian resolution: a link matches any trailing path suffix (`a/b/c`, `b/c`, `c`) of a note.
  const bySuffix = new Map<string, string[]>();
  for (const n of notes) {
    const parts = linkKey(n.path).split('/');
    for (let i = 0; i < parts.length; i++) {
      const key = parts.slice(i).join('/');
      bySuffix.set(key, [...(bySuffix.get(key) ?? []), n.path]);
    }
  }
  const resolve = (target: string): string[] => bySuffix.get(linkKey(target)) ?? [];
  const slugs = new Set(topicSlugs);
  const outgoing = new Map<string, Set<string>>();
  const inbound = new Set<string>();
  const sources = new Map<string, string[]>();
  const tagUse = new Map<string, number>();

  for (const n of notes) {
    const out = new Set<string>();
    for (const target of linkTargets(n.body)) {
      const hits = resolve(target);
      if (hits.length === 0) {
        // A private/unsafe target is not ours to report; an unresolved attachment is not a note link.
        if (isSafeVaultPath(target) && !ATTACHMENT.test(target)) add('dead_links', `${n.path} → ${target}`);
        continue;
      }
      for (const hit of hits) {
        if (hit === n.path) continue;
        out.add(hit); // ambiguous basename: every candidate counts as linked
        inbound.add(hit);
      }
    }
    outgoing.set(n.path, out);

    const fm = n.frontmatter;
    const src = typeof fm.source === 'string' ? fm.source.trim() : '';
    // Learned notes (consolidation) all carry `source: memory`: one shared value, not a duplicate.
    if (src && src !== 'memory') sources.set(src, [...(sources.get(src) ?? []), n.path]);

    const domain = Array.isArray(fm.domain) ? fm.domain.map(String).filter(Boolean) : [];
    if (domain.length === 0) add('no_domain', n.path);
    else if (domain.some((d) => !slugs.has(d))) add('unknown_domain', n.path);

    for (const t of new Set(Array.isArray(fm.tags) ? fm.tags.map(String) : [])) {
      tagUse.set(t, (tagUse.get(t) ?? 0) + 1);
    }

    const status = fm.status === undefined ? '' : String(fm.status);
    if (status && !CANONICAL_STATUS.has(status)) add('noncanonical_status', `${n.path} (${status})`);

    if (fm.type === 'lesson' && !LESSON_KINDS.has(String(fm.kind ?? ''))) add('lesson_malformed', `${n.path} (kind: ${String(fm.kind ?? 'missing')})`);

    const until = ymd(fm.valid_until);
    if (until && until.date < today && !isRetiredStatus(fm.status)) add('expired', `${n.path} (${until.date})`);
  }

  // supersedes / superseded_by must point at each other: X supersedes Y ⇒ Y carries superseded_by (and back).
  const byPath = new Map(notes.map((n) => [n.path, n]));
  for (const n of notes) {
    const pairs: [string, string][] = [['supersedes', 'superseded_by'], ['superseded_by', 'supersedes']];
    for (const [mine, theirs] of pairs) {
      for (const target of refs(n.frontmatter[mine])) {
        for (const tp of resolve(target)) {
          const t = byPath.get(tp);
          if (t && refs(t.frontmatter[theirs]).length === 0) {
            add('supersedes_unpaired', `${n.path} ${mine} ${t.path}`);
          }
        }
      }
    }
  }

  for (const n of notes) {
    if (outgoing.get(n.path)!.size === 0 && !inbound.has(n.path)) add('isolated', n.path);
  }
  for (const [src, paths] of sources) {
    if (paths.length > 1) add('duplicate_sources', `${src}: ${paths.join(', ')}`);
  }
  for (const [tag, uses] of tagUse) {
    if (normalizeTag(tag) !== tag) add('stray_tags', tag);
    if (uses === 1) add('singleton_tags', tag);
  }
  return { notes: notes.length, counts, samples };
}

/**
 * The weekly digest line: only the categories that changed since `prev`, with the delta
 * (`dead links 31 (−3)`). No previous snapshot → the non-zero counts, no delta. Nothing → ''.
 */
export function lintDeltaLine(prev: Partial<LintCounts> | undefined, cur: LintCounts): string {
  const parts: string[] = [];
  for (const k of Object.keys(cur) as LintKey[]) {
    if (k === 'singleton_tags') continue; // hundreds in a real vault — report/UI only, noise in a weekly line
    const label = k.replace(/_/g, ' ');
    if (!prev) {
      if (cur[k] !== 0) parts.push(`${label} ${cur[k]}`);
      continue;
    }
    const d = cur[k] - (prev[k] ?? 0);
    if (d !== 0) parts.push(`${label} ${cur[k]} (${d > 0 ? '+' : '−'}${Math.abs(d)})`);
  }
  return parts.length ? `Vault lint: ${parts.join(', ')}` : '';
}
