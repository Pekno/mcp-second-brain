import type { ServerContext } from '../context.js';
import { tagMatches } from '../tags.js';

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

/** True when a (normalized) vault path is reachable on this connection. Unscoped = always. */
export function vaultPathInScope(ctx: ServerContext, path: string): boolean {
  const folders = scopedVaultFolders(ctx);
  if (folders === undefined || folders === 'unconstrained') return true;
  return folders.some((f) => path === f || path.startsWith(`${f}/`));
}
