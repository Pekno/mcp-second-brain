import type { ServerContext } from './context.js';
import { isExternalAdapter, type Adapter, type Readable } from './adapters/types.js';
import { vaultPathInScope, vaultNoteLinked } from './routing/scope.js';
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

/**
 * `guardPath` for READS: a path outside the scoped folders is still allowed when the note is
 * domain-linked to an in-scope topic (see `vaultNoteLinked`). Writes keep using `guardPath`.
 */
export async function guardReadPath(ctx: ServerContext, path: string, read: Readable): Promise<string> {
  try {
    return guardPath(ctx, path);
  } catch (e) {
    if ((e as BrainError).code !== 'scope_blocked') throw e;
    const p = normalizeVaultPath(path, ctx.config.VAULT_PRIVATE_PREFIX);
    if (await vaultNoteLinked(ctx, p, read)) return p;
    throw e;
  }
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

/**
 * Invariant #2 for structured data (a note's frontmatter): every scalar at any depth is redacted,
 * and also scanned as the `key: value` line it is in the note, so `api_key: abc123` is caught the
 * way it would be in a body.
 */
export function redactDeep<T>(value: T, key = ''): T {
  if (typeof value === 'string' || typeof value === 'number') {
    const clean = redact(String(value));
    const line = `${key}: ${clean}`;
    const scanned = redact(line);
    if (scanned === line) return (clean === String(value) ? value : clean) as T;
    return (scanned.startsWith(`${key}: `) ? scanned.slice(key.length + 2) : scanned) as T;
  }
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, key)) as T;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, k)])) as T;
  }
  return value;
}
