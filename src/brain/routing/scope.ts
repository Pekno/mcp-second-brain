import type { ServerContext } from '../context.js';
import { tagMatches } from '../tags.js';
import type { Readable } from '../adapters/types.js';
import { noteDomains } from '../adapters/obsidian.js';

/**
 * Route-containment helpers for managed (scoped) connections. `scopeContext` already restricts
 * WHICH topics and adapters exist; these helpers restrict WHAT a routed adapter may expose — the
 * union of the in-scope topics' route slices. All of them read `t.sources[adapterId]` generically
 * (no adapter `instanceof`), interpreting only the shared route vocabulary: `tags` (Paperless,
 * Immich) and `folder` (Obsidian).
 */

/** Route slices of the in-scope topics that route `adapterId`; undefined = unscoped connection. */
export function scopedRoutes(ctx: ServerContext, adapterId: string): unknown[] | undefined {
  if (!ctx.scope) return undefined;
  return ctx.store
    .listTopics()
    .filter((t) => t.sources[adapterId] !== undefined)
    .map((t) => t.sources[adapterId]);
}

/**
 * Union of route `tags` across an adapter's in-scope slices — the tag boundary a scoped connection
 * may see through on that source. `'unconstrained'` when some in-scope topic routes the adapter
 * with NO tag filter (that topic legitimately spans the whole source, so the scope does too);
 * `undefined` when the connection is unscoped. An empty array means nothing is reachable.
 */
export function scopedRouteTags(
  ctx: ServerContext,
  adapterId: string,
): string[] | 'unconstrained' | undefined {
  const slices = scopedRoutes(ctx, adapterId);
  if (slices === undefined) return undefined;
  const tags: string[] = [];
  for (const slice of slices) {
    const t = (slice as { tags?: string[] }).tags;
    if (!t?.length) return 'unconstrained';
    tags.push(...t);
  }
  return [...new Set(tags)];
}

/** Does `candidate` fall under any scope tag (hierarchical: a scope tag gathers its descendants)? */
export function tagInScope(scopeTags: string[], candidate: string): boolean {
  return scopeTags.some((st) => tagMatches(st, candidate));
}

/**
 * Vault folders of the in-scope topics that route Obsidian. `'unconstrained'` when some in-scope
 * topic routes Obsidian without a `folder` (whole-vault route); `undefined` when unscoped.
 */
export function scopedVaultFolders(ctx: ServerContext): string[] | 'unconstrained' | undefined {
  const slices = scopedRoutes(ctx, 'obsidian');
  if (slices === undefined) return undefined;
  const folders: string[] = [];
  for (const slice of slices) {
    const folder = (slice as { folder?: string }).folder;
    if (!folder) return 'unconstrained';
    folders.push(folder.replace(/\/+$/, ''));
  }
  return folders;
}

/**
 * Vault folders of every topic whose effective sensitivity is `high` (FULL store, ancestor-max,
 * out-of-scope included), with the owning slug. A note under one of these is never reachable through
 * a `domain` side door: not from a topic search, not from a scoped read.
 */
export function highVaultFolders(ctx: ServerContext): { slug: string; folder: string }[] {
  const out: { slug: string; folder: string }[] = [];
  for (const t of ctx.store.listAllTopics()) {
    if (ctx.store.effectiveSensitivity(t.slug) !== 'high') continue;
    const folder = (t.sources.obsidian as { folder?: string } | undefined)?.folder;
    if (folder) out.push({ slug: t.slug, folder: folder.replace(/\/+$/, '') });
  }
  return out;
}

/** True when a (normalized) vault path is reachable on this connection. Unscoped = always. */
export function vaultPathInScope(ctx: ServerContext, path: string): boolean {
  const folders = scopedVaultFolders(ctx);
  if (folders === undefined || folders === 'unconstrained') return true;
  return folders.some((f) => path === f || path.startsWith(`${f}/`));
}

/**
 * READ-ONLY side door for a scoped connection: a vault note outside the in-scope folders is still
 * readable when its frontmatter `domain` names an in-scope topic (a bookmarked reel filed elsewhere).
 * Never under `_Private/` (callers pass an already-normalized path), never a trashed note, never under
 * the folder of a `high` topic (the full store's deny-list, so an out-of-scope `high` folder stays shut).
 * Fail-safe: an unreadable note or a malformed domain is "not readable". Writes never use this.
 *
 * shortcut: one extra note read per out-of-folder read (only when the folder check fails), so get_note
 *   on a linked note reads it twice and get_related filters hits one read each — fine at personal
 *   scale; cache the frontmatter on the context if it shows up.
 */
export async function vaultNoteLinked(ctx: ServerContext, path: string, read: Readable): Promise<boolean> {
  if (!ctx.scope || !path.endsWith('.md')) return false;
  if (highVaultFolders(ctx).some((h) => path === h.folder || path.startsWith(`${h.folder}/`))) return false;
  try {
    const { frontmatter } = await read.readNote(path);
    if (frontmatter.trashed_at !== undefined) return false;
    const mine = new Set(ctx.store.listTopics().map((t) => t.slug));
    return noteDomains(frontmatter).some((d) => mine.has(d));
  } catch {
    return false;
  }
}
