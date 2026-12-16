import { stringify as yamlStringify } from 'yaml';

/**
 * Note composition for externally-written vault notes. The runner writes through the
 * Obsidian REST API, NOT through the server's `create_note` tool, so the frontmatter
 * conventions are mirrored here: `domain` ties the note to a registered topic, tags are
 * normalized to the canonical form, and `agent-generated: true` marks provenance.
 */

/**
 * Canonical tag form — keep in sync with ../../src/tags.ts (`normalizeTag`). Copied, not
 * imported: the runner is an independent package and this is the only shared code; promote
 * to an npm workspace only if the shared surface ever grows.
 */
export function normalizeTag(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, '-')
    .replace(/-*\/-*/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/-{2,}/g, '-')
    .replace(/^[-/]+|[-/]+$/g, '');
}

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

export interface ReelNote {
  /** Reel shortcode, e.g. `DYh3sFeotZD` — names the mp4 and the source URL. */
  code: string;
  sourceUrl: string;
  author: string;
  /** ISO date the reel was processed (YYYY-MM-DD). */
  saved: string;
  /** LLM title; empty string falls back to no H1 (reel code names the file instead). */
  title: string;
  /** Summary body (Tags section already stripped via splitTags). */
  body: string;
  transcript: string;
  /** Extracted tags (already normalized by splitTags). */
  tags: string[];
}

export interface NoteConventions {
  /** Registered topic slug for `domain:` (e.g. `bookmarks/instagram`). */
  topicSlug: string;
  /** Canonical topic tags always stamped on (e.g. `bookmarks`, `instagram`). */
  topicTags: string[];
}

/** Compose the full note markdown: conventions frontmatter + summary + embed + transcript. */
export function composeNote(reel: ReelNote, conv: NoteConventions): string {
  const seen = new Set<string>();
  const tags = [...conv.topicTags, ...reel.tags]
    .map(normalizeTag)
    .filter((t) => t !== '' && !seen.has(t) && seen.add(t));

  const frontmatter = yamlStringify({
    domain: [conv.topicSlug],
    type: 'reel',
    status: 'active',
    created: reel.saved,
    'agent-generated': true,
    tags,
    source: reel.sourceUrl,
    author: reel.author,
    saved: reel.saved,
  }).trimEnd();

  return (
    `---\n${frontmatter}\n---\n\n` +
    (reel.title ? `# ${reel.title}\n\n` : '') +
    `${reel.body}\n\n` +
    `## Source\n\n![[${reel.code}.mp4]]\n\n` +
    `## Transcript\n\n${reel.transcript || '(no speech detected)'}\n`
  );
}

/** Note basename: `{date}_{slug}` or `{date}_{code}` when there is no title. */
export function noteBasename(saved: string, title: string, code: string): string {
  const slug = slugify(title);
  return `${saved}_${slug || code}`;
}
