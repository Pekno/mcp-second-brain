import type { Config } from './config.js';
import { AdapterRegistry } from './adapters/registry.js';
import type { TopicStore } from './taxonomy/store.js';
import type { MemoryIndex } from './memory/index.js';
import type { Embedder } from './memory/embedder.js';

/**
 * Everything a tool handler needs, assembled once at startup. Tools depend on
 * this bundle (and the capability registry inside it) rather than on concrete
 * adapters or globals — which keeps them testable and source-agnostic.
 */
export interface ServerContext {
  config: Config;
  registry: AdapterRegistry;
  store: TopicStore;
  /** Injected clock so handlers and the store stay deterministic under test. */
  now: () => string;
  /**
   * Managed-connection topic scope: allowed root slugs (descendants included). When set, `store`
   * and `registry` are already the scoped views built by `scopeContext`; tools use this only for
   * the route-containment checks that need to know a scope is active. Unset = unscoped.
   */
  scope?: readonly string[];
  /** The vault's keyword + semantic index (MEMORY_SEARCH). Built once at startup; unset = off. */
  memory?: { index: MemoryIndex; embedder?: Embedder };
  /** Who this connection is (OAuth `sub@client`), for the call log only. Unset on stdio. */
  caller?: string;
}

export const isoNow = (): string => new Date().toISOString();

/**
 * Parse a raw scope declaration (`TOPIC_SCOPE` env, `topic_scope` JWT claim, `?scope=` UI param)
 * into root slugs. Fail-safe: a present-but-empty/garbage value yields `[]` (empty view), never
 * "everything"; only `undefined` in means unscoped out.
 */
export function parseScopeRoots(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  return [...new Set(raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

/**
 * Build the managed view of a context for a scoped connection: the store restricted to `roots`
 * (+ descendants), and the registry restricted to adapters that some in-scope topic actually
 * routes — an adapter absent from every in-scope topic's `sources` is unusable on the connection.
 * `undefined` roots = unscoped, the context passes through untouched.
 */
export function scopeContext(ctx: ServerContext, roots: string[] | undefined): ServerContext {
  if (roots === undefined) return ctx;
  const store = ctx.store.scoped(roots);
  const routed = new Set(store.listTopics().flatMap((t) => Object.keys(t.sources)));
  const registry = new AdapterRegistry();
  for (const adapter of ctx.registry.all()) {
    if (routed.has(adapter.id)) registry.register(adapter);
  }
  return { ...ctx, scope: roots, store, registry };
}
