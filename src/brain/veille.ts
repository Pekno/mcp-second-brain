import type { ServerContext } from './context.js';
import type { TopicLook } from './taxonomy/store.js';
import type { Readable } from './adapters/types.js';
import { BrainError, guardPath, redact } from './gates.js';
import { noteSection, serializeNote } from './conventions.js';
import { obsidian } from './core.js';
import { hintVaultWrite } from './memory/sync.js';

/**
 * The veille view: cards built from the notes of the bookmarks topic — saved reels, YouTube videos
 * and starred GitHub repositories, all `type: reel` and told apart by their `source` URL. Read-only.
 * Never returns a transcript or a raw body — only the summary parts a card needs.
 */

/** Mirrors the runner's `BOOKMARKS_TOPIC` (runner/src/veille.ts): the runner is a separate package, so it can't be imported. */
export const VEILLE_TOPIC = 'projects/bookmarked-instagram-ideas';

export const VEILLE_CATEGORIES = ['ai-agents', 'dev-tools', 'self-hosting', 'web-design', 'finance', 'home', 'other'] as const;
export type VeilleCategory = (typeof VEILLE_CATEGORIES)[number];

/** Tag families → category, for notes that predate the `category` frontmatter. First match wins. */
export const TAG_CATEGORY: Record<string, VeilleCategory> = {
  'claude-code': 'ai-agents', claudecode: 'ai-agents', 'ai-agents': 'ai-agents', aiagents: 'ai-agents',
  llm: 'ai-agents', claude: 'ai-agents', ai: 'ai-agents', agents: 'ai-agents', mcp: 'ai-agents',
  docker: 'self-hosting', selfhosted: 'self-hosting', 'self-hosting': 'self-hosting', 'self-hosted': 'self-hosting',
  homelab: 'self-hosting', nas: 'self-hosting',
  css: 'web-design', design: 'web-design', ui: 'web-design', ux: 'web-design', 'web-design': 'web-design',
  frontend: 'web-design', tailwind: 'web-design',
  finance: 'finance', investing: 'finance', pea: 'finance', bourse: 'finance', etf: 'finance',
  maison: 'home', home: 'home', bricolage: 'home', diy: 'home',
  dev: 'dev-tools', tools: 'dev-tools', git: 'dev-tools', vscode: 'dev-tools', cli: 'dev-tools', github: 'dev-tools',
};

/** Where a note comes from. All three are `type: reel`: only the `source` URL tells them apart. */
export const VEILLE_ORIGINS = ['instagram', 'youtube', 'github'] as const;
export type VeilleOrigin = (typeof VEILLE_ORIGINS)[number];

/** Read off the card's source URL, as the web screen does for its link label (`ORIGINS` in web/src/screens/Veille.tsx): anything else is a reel. */
function originOf(card: Pick<VeilleCard, 'source'>): VeilleOrigin {
  let host = '';
  try {
    host = new URL(card.source ?? '').hostname;
  } catch {
    /* no usable URL: a reel */
  }
  return /(^|\.)youtube\.com$/.test(host) ? 'youtube' : /(^|\.)github\.com$/.test(host) ? 'github' : 'instagram';
}

export interface VeilleCard {
  path: string;
  title: string;
  description: string;
  ideas: string[];
  worthKnowing: string[];
  tags: string[];
  category: VeilleCategory;
  categorySource: 'frontmatter' | 'tags';
  author: string;
  saved: string;
  /** the item's URL (reel, video, repository), only when http(s) */
  source: string | null;
  code: string | null;
  /** true when the note had no speech to transcribe and no on-screen text was read either: the summary comes from the caption */
  captionOnly: boolean;
  /** `video` is null for a video kept elsewhere (YouTube): the note embeds its poster alone */
  media: { video: string | null; still: string } | null;
  /** trash only: when the reel was moved to the trash (frontmatter `trashed_at`) */
  trashedAt?: string;
}

export interface VeillePage {
  cards: VeilleCard[];
  nextCursor: string | null;
}

/** Trashed reels live in this subfolder of the veille folder; the listing is flat, so they never show up as live reels. */
export const TRASH_DIR = 'Corbeille';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;
const READ_BUDGET = 120;
const CONCURRENCY = 6;

const isCategory = (v: unknown): v is VeilleCategory => (VEILLE_CATEGORIES as readonly string[]).includes(v as string);
const isOrigin = (v: unknown): v is VeilleOrigin => (VEILLE_ORIGINS as readonly string[]).includes(v as string);

const bullets = (section: string | null): string[] =>
  (section ?? '')
    .split('\n')
    .slice(1)
    .map((l) => /^\s*[-*]\s+(.*\S)\s*$/.exec(l)?.[1])
    .filter((l): l is string => Boolean(l))
    .map(redact);

const strOf = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

interface Parsed extends VeilleCard {
  /** dedupe key: the reel URL, else the media code */
  key: string;
}

function parseCard(path: string, fm: Record<string, unknown>, body: string): Parsed | null {
  if (fm.type !== undefined && fm.type !== 'reel') return null;
  const fileName = path.slice(path.lastIndexOf('/') + 1);
  const title = /^#\s+(.+?)\s*$/m.exec(body)?.[1] ?? fileName.replace(/\.md$/, '');
  const description = /^\*\*(.+)\*\*\s*$/m.exec(body)?.[1] ?? '';
  const video = /!\[\[([\w-]+)\.mp4/.exec(body)?.[1] ?? null;
  const code = video ?? /!\[\[([\w-]+)\.jpg/.exec(body)?.[1] ?? null;
  const section = noteSection(body, 'Transcript');
  const transcript = (section ?? '').split('\n').slice(1).join('\n').trim();
  // No Transcript section at all (a repository): there was nothing to transcribe, so nothing is missing.
  // An "On screen" section (the runner's look at a video without speech): the summary had that text too.
  const captionOnly =
    section !== null && noteSection(body, 'On screen') === null && (transcript === '' || /^\(no speech detected\)$/i.test(transcript));
  const tags = (Array.isArray(fm.tags) ? fm.tags : []).map(String).filter(Boolean);
  const fmCategory = strOf(fm.category);
  const fromTags = tags.map((t) => TAG_CATEGORY[t.toLowerCase().replace(/^#/, '')]).find(Boolean);
  const url = strOf(fm.source);
  const folder = path.slice(0, path.lastIndexOf('/'));
  return {
    key: url || code || path,
    path,
    title: redact(title),
    description: redact(description),
    ideas: bullets(noteSection(body, 'Ideas & actions')),
    worthKnowing: bullets(noteSection(body, 'Worth knowing')),
    tags: tags.map(redact),
    category: isCategory(fmCategory) ? fmCategory : (fromTags ?? 'other'),
    categorySource: isCategory(fmCategory) ? 'frontmatter' : 'tags',
    author: redact(strOf(fm.author)),
    saved: strOf(fm.saved).slice(0, 10) || fileName.slice(0, 10),
    source: /^https?:\/\//i.test(url) ? redact(url) : null,
    code,
    captionOnly,
    trashedAt: redact(strOf(fm.trashed_at)) || undefined,
    media: code ? { video: video && `${folder}/media/${video}.mp4`, still: `${folder}/media/${code}.jpg` } : null,
  };
}

/** The topic's note files, newest first (names start with the saved date), or null when the topic isn't visible. */
async function listFiles(ctx: ServerContext, sub?: string): Promise<{ read: Readable; paths: string[] } | null> {
  const read = ctx.registry.readable('obsidian');
  const base = ctx.store.getTopic(VEILLE_TOPIC) ? ctx.store.folderForTopic(VEILLE_TOPIC) : undefined;
  if (!read || !base) return null;
  const folder = sub ? `${base.replace(/\/+$/, '')}/${sub}` : base;
  try {
    guardPath(ctx, folder);
  } catch {
    return null;
  }
  const prefix = `${folder.replace(/\/+$/, '')}/`;
  const paths: string[] = [];
  for (const n of await read.listFolder(folder)) {
    try {
      guardPath(ctx, n.path);
    } catch {
      continue;
    }
    if (n.path.startsWith(prefix) && !n.path.slice(prefix.length).includes('/') && n.path.endsWith('.md')) paths.push(n.path);
  }
  return { read, paths: paths.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)) };
}

const nameOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/** Read `paths` with bounded concurrency, preserving order; an unreadable note is null. */
async function readAll(read: Readable, paths: string[]): Promise<(Parsed | null)[]> {
  const out: (Parsed | null)[] = [];
  for (let i = 0; i < paths.length; i += CONCURRENCY) {
    out.push(
      ...(await Promise.all(
        paths.slice(i, i + CONCURRENCY).map(async (p) => {
          try {
            const n = await read.readNote(p);
            return parseCard(p, n.frontmatter, n.body);
          } catch {
            return null;
          }
        }),
      )),
    );
  }
  return out;
}

export async function veillePage(
  ctx: ServerContext,
  args: { cursor?: string; category?: string; origin?: string; limit?: number } = {},
): Promise<VeillePage> {
  const listing = await listFiles(ctx);
  if (!listing) return { cards: [], nextCursor: null };
  const { read, paths } = listing;
  const limit = Math.min(Math.max(Math.trunc(args.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const category = isCategory(args.category) ? args.category : undefined;
  const origin = isOrigin(args.origin) ? args.origin : undefined;
  const cursor = args.cursor;
  let i = cursor ? paths.findIndex((p) => nameOf(p) < cursor) : 0;
  if (i < 0) i = paths.length;

  const cards: VeilleCard[] = [];
  // shortcut: dedupe by source within a page only — pages are independent reads, so a duplicate on
  // another page can't be seen (the 101 duplicates were removed from the vault on 2026-12-16).
  const seen = new Set<string>();
  let reads = 0;
  while (i < paths.length && cards.length < limit && reads < READ_BUDGET) {
    const batch = paths.slice(i, i + Math.min(CONCURRENCY, READ_BUDGET - reads));
    reads += batch.length;
    for (const parsed of await readAll(read, batch)) {
      if (cards.length >= limit) break;
      i++;
      if (!parsed || seen.has(parsed.key)) continue;
      seen.add(parsed.key);
      if (category && parsed.category !== category) continue;
      if (origin && originOf(parsed) !== origin) continue;
      const { key: _key, ...card } = parsed;
      cards.push(card);
    }
    if (cards.length >= limit) break;
  }
  return { cards, nextCursor: i < paths.length && i > 0 ? nameOf(paths[i - 1]!) : null };
}

export interface VeilleCounts {
  total: number;
  categories: Record<string, number>;
  origins: Record<string, number>;
  /** The topic each category is about (CATEGORY_TOPIC), so its cards wear that topic's colour; null = none in view */
  topics: Record<string, TopicLook | null>;
}

/** The topic a reel category is about. A missing or out-of-scope topic just leaves the category grey. */
export const CATEGORY_TOPIC: Record<VeilleCategory, string | null> = {
  'ai-agents': 'projects', 'dev-tools': 'projects', 'self-hosting': 'projects', 'web-design': 'projects',
  finance: 'finance', home: 'house', other: null,
};

const COUNTS_TTL_MS = 10 * 60_000;
// Per effective scope (a scoped view builds a fresh store per request, so the store can't be the key).
// Hung off the shared config object so independent contexts (tests) never share entries. The
// in-flight promise is cached too: concurrent cold calls do one read pass.
const countsCache = new WeakMap<object, Map<string, { at: number; counts: Promise<VeilleCounts> }>>();

export function veilleCounts(ctx: ServerContext): Promise<VeilleCounts> {
  const at = Date.parse(ctx.now());
  const byScope = countsCache.get(ctx.config) ?? new Map();
  countsCache.set(ctx.config, byScope);
  const key = ctx.scope?.join(',') ?? '*';
  const hit = byScope.get(key);
  if (hit && at - hit.at < COUNTS_TTL_MS) return hit.counts;
  const counts = countAll(ctx);
  byScope.set(key, { at, counts });
  counts.catch(() => byScope.delete(key)); // a failed pass is not cached
  return counts;
}

async function countAll(ctx: ServerContext): Promise<VeilleCounts> {
  const counts: VeilleCounts = {
    total: 0,
    categories: Object.fromEntries(VEILLE_CATEGORIES.map((c) => [c, 0])),
    origins: Object.fromEntries(VEILLE_ORIGINS.map((o) => [o, 0])),
    topics: Object.fromEntries(VEILLE_CATEGORIES.map((c) => {
      const slug = CATEGORY_TOPIC[c];
      return [c, (slug && ctx.store.look(slug)) || null];
    })),
  };
  const listing = await listFiles(ctx);
  if (listing) {
    const seen = new Set<string>();
    for (const p of await readAll(listing.read, listing.paths)) {
      if (!p || seen.has(p.key)) continue;
      seen.add(p.key);
      counts.total++;
      counts.categories[p.category]!++;
      counts.origins[originOf(p)]!++;
    }
  }
  return counts;
}

/**
 * Authorise one media file (a still or a video) of the vault: path through `guardPath`, only
 * `.jpg`/`.mp4`. Returns the normalized path and the content type the server must send.
 */
export function mediaTarget(
  ctx: ServerContext,
  rawPath: string,
): { path: string; type: 'image/jpeg' | 'video/mp4' } {
  let path: string;
  try {
    path = guardPath(ctx, rawPath);
  } catch (e) {
    throw e instanceof BrainError ? e : new BrainError('invalid_path', (e as Error).message);
  }
  // Only the veille topic's own media folder, flat: never the rest of the vault. The scoped store
  // has no such topic for a session scoped away from it, so that session misses.
  const folder = ctx.store.getTopic(VEILLE_TOPIC) ? ctx.store.folderForTopic(VEILLE_TOPIC) : undefined;
  const prefix = folder ? `${folder.replace(/\/+$/, '')}/media/` : undefined;
  if (!prefix || !path.startsWith(prefix) || path.slice(prefix.length).includes('/')) {
    throw new BrainError('invalid_path', 'Only reel media is served');
  }
  const ext = path.slice(path.lastIndexOf('.')); // case-sensitive on purpose: .JPG/.MD are refused
  const type = ext === '.jpg' ? 'image/jpeg' : ext === '.mp4' ? 'video/mp4' : null;
  if (!type) throw new BrainError('unsupported_media', 'Only .jpg and .mp4 are served');
  return { path, type };
}

/** The bytes of an already authorised media path (`mediaTarget`), via the `MediaReadable` capability. */
export async function readVaultMedia(ctx: ServerContext, path: string): Promise<ReadableStream<Uint8Array> | Uint8Array> {
  const media = ctx.registry.mediaReadable('obsidian');
  if (!media) throw new BrainError('adapter_unavailable', 'No media source configured');
  try {
    return await media.readMedia(path);
  } catch (e) {
    if (/not found/i.test((e as Error).message)) throw new BrainError('not_found', 'Media not found');
    throw e;
  }
}

// ── trash ────────────────────────────────────────────────────────────────────

/** Trashed reels, newest-trashed first (the trash is small: one read pass, no paging). */
export async function veilleTrash(ctx: ServerContext): Promise<VeillePage> {
  const listing = await listFiles(ctx, TRASH_DIR);
  if (!listing) return { cards: [], nextCursor: null };
  const cards = (await readAll(listing.read, listing.paths.slice(0, READ_BUDGET)))
    .filter((p): p is Parsed => p !== null)
    .map(({ key: _key, ...card }) => card);
  cards.sort((a, b) => (b.trashedAt ?? '').localeCompare(a.trashedAt ?? ''));
  return { cards, nextCursor: null };
}

/** The veille folder of this (scoped) context; refuses when the topic is not visible. */
function veilleFolder(ctx: ServerContext): string {
  const folder = ctx.store.getTopic(VEILLE_TOPIC) ? ctx.store.folderForTopic(VEILLE_TOPIC) : undefined;
  if (!folder) throw new BrainError('unknown_topic', 'Veille topic is not available');
  return folder.replace(/\/+$/, '');
}

/** `dir` must be exactly the parent folder of `path`, and `path` a .md note. */
function requireIn(path: string, dir: string, what: string): void {
  if (!path.endsWith('.md') || path.slice(0, path.lastIndexOf('/')) !== dir) {
    throw new BrainError('invalid_path', `Not a reel ${what}`);
  }
}

/** `<dir>/<name>`, suffixed `-2`, `-3`… when taken. */
async function freeName(ctx: ServerContext, dir: string, name: string): Promise<string> {
  const { write } = obsidian(ctx);
  const stem = name.replace(/\.md$/, '');
  for (let n = 1; ; n++) {
    const to = guardPath(ctx, `${dir}/${n === 1 ? stem : `${stem}-${n}`}.md`);
    if (!(await write.exists(to))) return to;
  }
}

async function relocate(ctx: ServerContext, from: string, dir: string, patch: (fm: Record<string, unknown>) => Record<string, unknown>) {
  const { read, write } = obsidian(ctx);
  const current = await read.readNote(from);
  if (current.frontmatter.type !== undefined && current.frontmatter.type !== 'reel') throw new BrainError('invalid_path', 'Not a reel note');
  const to = await freeName(ctx, dir, nameOf(from));
  // Move first, patch at the destination: a failed move leaves the note untouched, and a failed patch
  // leaves it in its new folder with its old frontmatter, which a retry of the opposite move still handles.
  await write.moveNote(from, to);
  hintVaultWrite(ctx, from, to);
  countsCache.delete(ctx.config);
  await write.updateNote(to, serializeNote(patch({ ...current.frontmatter }), current.body));
  return { from, to };
}

/**
 * Move a reel note to `<veille folder>/Corbeille/` (recoverable; the media stays where it is, so the
 * runner's importer, which treats a `media/<code>.mp4` as imported, never re-imports it).
 */
export async function trashVeilleNote(ctx: ServerContext, args: { path: string; confirm?: boolean }) {
  const path = guardPath(ctx, args.path);
  if (args.confirm !== true) throw new BrainError('confirmation_required', 'trashing a reel requires confirm: true');
  const folder = veilleFolder(ctx);
  requireIn(path, folder, 'note of the veille folder');
  return relocate(ctx, path, guardPath(ctx, `${folder}/${TRASH_DIR}`), (fm) => {
    if (fm.trashed_at === undefined && fm.status !== undefined) fm.previous_status = fm.status; // a retry keeps the first one
    return { ...fm, status: 'archived', trashed_at: ctx.now() };
  });
}

/** Move a trashed reel back to the veille folder, restoring its previous status. */
export async function restoreVeilleNote(ctx: ServerContext, args: { path: string; confirm?: boolean }) {
  const path = guardPath(ctx, args.path);
  if (args.confirm !== true) throw new BrainError('confirmation_required', 'restoring a reel requires confirm: true');
  const folder = veilleFolder(ctx);
  requireIn(path, `${folder}/${TRASH_DIR}`, 'note of the trash');
  return relocate(ctx, path, guardPath(ctx, folder), (fm) => {
    if (fm.trashed_at === undefined) return fm; // never patched (a failed trash patch): its status is the real one
    const { status: _s, trashed_at: _t, previous_status: prev, ...rest } = fm;
    return prev === undefined ? rest : { ...rest, status: prev };
  });
}
