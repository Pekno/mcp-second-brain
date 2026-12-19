import { parse as yamlParse } from 'yaml';
import { normalizeTag } from './shared/tags.js';

/** Note helpers. The brain's `create_note` stamps the frontmatter; this file builds bodies and tags. */

/**
 * Tags a runner note always carries, taken from the folder it lands in: `Bookmarks/Instagram` →
 * `bookmarks`, `instagram`. The folder names the KIND of capture, so a later `Bookmarks/YouTube`
 * or `Bookmarks/Articles` import gets `bookmarks` + its source, while the `domain` slug is free to
 * name whichever topic routes the folder (its path, e.g. `projects/…`, would make poor tags).
 */
export function folderTags(folder: string): string[] {
  return folder.split('/').map(normalizeTag).filter(Boolean);
}

/** Lowercase, keep alphanumerics, join the first few words with hyphens (port of the Python slugify). */
export function slugify(text: string, maxWords = 7): string {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.slice(0, maxWords).join('-').slice(0, 60).replace(/^-+|-+$/g, '');
}

const TAGS_HEADING = /^##\s+Tags\s*$/im;

/**
 * Split Claude's Markdown into (body without the Tags section, tag list). The summarize
 * prompt ends with a `## Tags` line of `#hashtags`; those are lifted into frontmatter and
 * the inline section dropped so they aren't duplicated. Order preserved, de-duplicated.
 */
export function splitTags(summary: string): { body: string; tags: string[] } {
  const parts = summary.split(TAGS_HEADING);
  const body = (parts[0] ?? '').trimEnd();
  const tags: string[] = [];
  if (parts.length > 1) {
    const seen = new Set<string>();
    for (const m of (parts[1] ?? '').matchAll(/#([A-Za-z0-9][\w/-]*)/g)) {
      const t = normalizeTag(m[1] ?? '');
      if (t && !seen.has(t)) {
        seen.add(t);
        tags.push(t);
      }
    }
  }
  return { body, tags };
}

/** The veille categories (accepted 2026-12-15): AI and agents, dev tools, self-hosting, web and design, finance, home, other. */
export const CATEGORIES = ['ai-agents', 'dev-tools', 'self-hosting', 'web-design', 'finance', 'home', 'other'] as const;

/** Normalized `tags:` of a note's frontmatter; [] when it has none or the YAML is broken. */
export function frontmatterTags(markdown: string): string[] {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1];
  if (!fm) return [];
  try {
    const tags = (yamlParse(fm) as { tags?: unknown } | null)?.tags;
    return Array.isArray(tags) ? tags.map((t) => normalizeTag(String(t))).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** Spelling variants share a key: `claudecode`, `claude-code` → `claudecode`. */
const tagKey = (t: string): string => t.replace(/-/g, '');

/**
 * The `limit` most used tags over `notes` (one tag list per note), `exclude` left out. Variants
 * that differ only by hyphens are counted as one tag, spelled with the most hyphens: `claude-code`.
 */
export function topTags(notes: string[][], limit: number, exclude: string[] = []): string[] {
  const skip = new Set(exclude.map(tagKey));
  const byKey = new Map<string, { count: number; forms: Map<string, number> }>();
  for (const tags of notes) {
    for (const t of new Set(tags)) {
      const key = tagKey(t);
      if (!key || skip.has(key)) continue;
      const e = byKey.get(key) ?? { count: 0, forms: new Map<string, number>() };
      e.count++;
      e.forms.set(t, (e.forms.get(t) ?? 0) + 1);
      byKey.set(key, e);
    }
  }
  const hyphens = (t: string): number => t.split('-').length;
  return [...byKey.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map((e) => [...e.forms].sort((a, b) => hyphens(b[0]) - hyphens(a[0]) || b[1] - a[1])[0]![0]);
}

export interface ParsedSummary {
  /** The summary without its Category and Tags sections. */
  body: string;
  tags: string[];
  category: string;
  /** Raw slugs from the "## Related topics" section, unchecked (the job validates them against the brain's list). */
  topics: string[];
  /** Why the summary must not be written as is; empty when it passes. */
  problems: string[];
}

/** Doubled brackets spaced out: "[[" would be a wikilink in the vault, and after "!" an embed. */
export const noWikilinks = (text: string): string => text.replace(/\[(?=\[)/g, '[ ').replace(/\](?=\])/g, '] ');

const CATEGORY_SECTION = /^##\s+Category\s*$\s*^(.*)$\n?/im;

const TOPICS_SECTION = /^##\s+Related topics[ \t]*$\s*(^[^#\s].*$\n?)?/im;

/**
 * Split and check the summarizer's Markdown before it becomes a note. Tags are respelled to the
 * vocabulary's form, and only the first tag outside the vocabulary is kept (the prompt allows one
 * new theme per reel); more than six are cut. What can't be fixed in code is reported as a problem.
 */
export function parseSummary(summary: string, vocabulary: string[] = []): ParsedSummary {
  const split = splitTags(summary);
  const categoryLine = CATEGORY_SECTION.exec(summary)?.[1] ?? ''; // found before or after Tags
  // A summary never links or embeds: "[[" would be a wikilink in the vault, and an embed above
  // "## Source" would pass for the item's own media. Doubled brackets are spaced out, not rejected:
  // a repository about wikilinks, TOML or bash quotes them in good faith, on every retry.
  const body = noWikilinks(split.body.replace(TOPICS_SECTION, '').replace(CATEGORY_SECTION, '')).trimEnd();
  const topics = (TOPICS_SECTION.exec(summary)?.[1] ?? '').split(/[\s,]+/).filter((s) => s && s.toLowerCase() !== 'none');
  const category = normalizeTag(categoryLine.replace(/[`*#]/g, ''));

  const known = new Map(vocabulary.map((t) => [tagKey(t), t]));
  const tags: string[] = [];
  let newTags = 0;
  for (const t of split.tags) {
    const canonical = known.get(tagKey(t));
    if (canonical === undefined && known.size > 0 && newTags++ >= 1) continue;
    const tag = canonical ?? t;
    if (!tags.includes(tag)) tags.push(tag);
  }
  tags.splice(6);

  const problems: string[] = [];
  const firstLine = body.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  if (!/^\*\*[^*].*\*\*$/.test(firstLine)) problems.push('the first line is not a bold one-line description');
  if (!/^##\s+Ideas & actions\s*$/m.test(body)) problems.push('the "## Ideas & actions" section is missing');
  if (tags.length < 3) problems.push(`it has ${tags.length} usable tag(s), 3 to 6 are needed`);
  if (!(CATEGORIES as readonly string[]).includes(category)) {
    problems.push(`the category "${categoryLine.trim()}" is not one of ${CATEGORIES.join(', ')}`);
  }
  return { body, tags, category, topics, problems };
}

export interface ReelBody {
  /** Reel shortcode, e.g. `DYh3sFeotZD`: names the mp4. */
  code: string;
  /** LLM title; empty string means no H1 (the reel code names the file instead). */
  title: string;
  /** Summary body (Tags/Category sections already stripped). */
  body: string;
  onscreen?: string;
  transcript: string;
}

export interface VeilleBody {
  /** H1; empty string means none. */
  title: string;
  /** Summary body (Tags/Category sections already stripped). */
  body: string;
  /** What goes under "## Source": an embed, a link, or both. */
  source: string;
  /** What a look at a video without speech read on screen; no "On screen" section when empty or left out. */
  onscreen?: string;
  /** Left out for a source with nothing to transcribe (a repository): no Transcript section at all. */
  transcript?: string;
}

/** The note body `create_note` receives, for any veille source: H1, summary, source, on-screen text, transcript. */
export function veilleBody(n: VeilleBody): string {
  return (
    (n.title ? `# ${n.title}\n\n` : '') +
    `${n.body}\n\n` +
    `## Source\n\n${n.source}\n` +
    (n.onscreen ? `\n## On screen\n\n${n.onscreen}\n` : '') +
    (n.transcript === undefined ? '' : `\n## Transcript\n\n${n.transcript || '(no speech detected)'}\n`)
  );
}

/** A reel's note body: H1, summary, mp4 embed, on-screen text, transcript. */
export function reelBody(reel: ReelBody): string {
  return veilleBody({ title: reel.title, body: reel.body, source: `![[${reel.code}.mp4]]`, onscreen: reel.onscreen, transcript: reel.transcript });
}

/** Note basename: `{date}_{slug}` or `{date}_{code}` when there is no title. */
export function noteBasename(saved: string, title: string, code: string): string {
  const slug = slugify(title);
  return `${saved}_${slug || code}`;
}
