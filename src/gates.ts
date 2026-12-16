import type { ServerContext } from './context.js';
import { isExternalAdapter, type Adapter } from './adapters/types.js';
import { vaultPathInScope } from './routing/scope.js';
import { normalizeVaultPath, scanForSecrets } from './security.js';

/** A refusal or failure carrying a structured `code`; `guard()` maps it to `fail(code, message)`. */
export class BrainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BrainError';
  }
}

/**
 * Normalize a vault path (invariant #1) and, on a managed connection, refuse paths outside the
 * in-scope topics' folders. Every vault path crosses this — the single seam that keeps a scoped
 * connection inside its subtree.
 */
export function guardPath(ctx: ServerContext, path: string): string {
  const p = normalizeVaultPath(path, ctx.config.VAULT_PRIVATE_PREFIX);
  if (!vaultPathInScope(ctx, p)) {
    throw new BrainError('scope_blocked', `Path '${p}' is outside this connection's topic scope`);
  }
  return p;
}

/** Is any of these topics `high`? Always the inherited (ancestor-max) sensitivity, never the raw column. */
export function isHigh(ctx: ServerContext, slugs: readonly string[]): boolean {
  return slugs.some((slug) => ctx.store.effectiveSensitivity(slug) === 'high');
}

/** Invariant #3: true when `adapter` is off-box and any of the topics is `high`. */
export function externalBlocked(
  ctx: ServerContext,
  adapter: Adapter,
  slugs: readonly string[],
): boolean {
  return isExternalAdapter(adapter) && isHigh(ctx, slugs);
}

/** Invariant #2: redact secrets from outbound text. */
export function redact(text: string): string {
  return scanForSecrets(text).clean;
}
