import { createHash } from 'node:crypto';
import type { ServerContext } from '../context.js';
import type { Readable } from '../adapters/types.js';
import { isSafeVaultPath } from '../security.js';
import { log } from '../logging.js';
import { chunkNote } from './chunk.js';
import { noteTags, noteDomains } from '../adapters/obsidian.js';
import type { MemoryIndex } from './index.js';

const CONCURRENCY = 6;
/** A walk that returns fewer than this share of the indexed documents is treated as a failed walk. */
const MIN_WALK_RATIO = 0.5;
/** One run removes at most this share of the index (at least one document) unless `force`. */
const MAX_REMOVE_RATIO = 0.05;
/** A note the brain wrote is re-indexed this long after the last write (debounced). */
export const HINT_DELAY_MS = 60_000;

export interface ReconcileOptions {
  /** Report only: read the vault and the index, change nothing. */
  dryRun?: boolean;
  /** Lift the 5% removal cap (never the walk guard). */
  force?: boolean;
  /** Mini-pass: refresh only the queued paths (write hints, notes search found stale) instead of the whole vault. */
  queued?: boolean;
}

export interface ReconcileReport {
  mode: 'full' | 'queued';
  dryRun: boolean;
  /** Eligible notes in the vault (full runs). */
  vault: number;
  /** Documents in the index after the run. */
  documents: number;
  added: number;
  replaced: number;
  moved: number;
  removed: number;
  unchanged: number;
  skipped: number;
  failed: number;
  /** Stale hits search dropped or found with a moved heading since the last run. */
  stale: number;
  /** Why the run stopped short, if it did: the alert-worthy cases. */
  stopped?: 'walk-failed' | 'walk-short' | 'prune-guard' | 'busy';
  /** Removals a guard held back. */
  held?: number;
}

const running = new WeakSet<MemoryIndex>();
const bound = new WeakMap<MemoryIndex, ServerContext>();
const timers = new WeakMap<MemoryIndex, NodeJS.Timeout>();

/** Remember the unscoped context for the index, so debounced hints reach the vault whatever context queued them. */
export function bindMemoryContext(ctx: ServerContext): void {
  if (ctx.memory) bound.set(ctx.memory.index, ctx);
}

const hashOf = (tags: string[], domain: string[], body: string): string =>
  createHash('sha256').update(JSON.stringify(tags)).update('\0').update(JSON.stringify(domain)).update('\0').update(body).digest('hex');

const empty = (mode: ReconcileReport['mode'], dryRun: boolean): ReconcileReport => ({
  mode, dryRun, vault: 0, documents: 0, added: 0, replaced: 0, moved: 0, removed: 0,
  unchanged: 0, skipped: 0, failed: 0, stale: 0,
});

async function pool<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async (): Promise<void> => {
    for (let x = queue.shift(); x !== undefined; x = queue.shift()) await fn(x);
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

/**
 * Reconcile the index with the vault, one direction only (vault → index); this is the only code that
 * writes `memory.db`. Content-addressed: a changed note is re-put (only its changed chunks are
 * re-embedded), a vanished note whose exact content shows up at a new path is a MOVE (path rewritten,
 * nothing re-embedded), the rest of the vanished are removed. Idempotent: a second run changes nothing.
 * Guards: a failed or implausibly short walk stops the run; removals above 5% need `force` (notes that
 * became private/unsafe are always removed). A dry run, or a run stopped by a guard, keeps the queues.
 */
export async function reconcileIndex(ctx: ServerContext, opts: ReconcileOptions = {}): Promise<ReconcileReport> {
  const { memory } = ctx;
  const vault = ctx.registry.readable('obsidian');
  const dryRun = opts.dryRun ?? false;
  const report = empty(opts.queued ? 'queued' : 'full', dryRun);
  if (!memory || !vault) return report;
  const { index } = memory;
  if (running.has(index)) return { ...report, stopped: 'busy' };
  running.add(index);
  try {
    const known = new Map(index.list().map((d) => [d.path, d]));
    const canEmbed = memory.embedder ? await memory.embedder.available() : false;
    const embedder = canEmbed ? memory.embedder : undefined;
    const prefix = ctx.config.VAULT_PRIVATE_PREFIX;
    const safe = (p: string): boolean => isSafeVaultPath(p, prefix);
    const syncedAt = ctx.now();
    // Queues are only consumed by a real run that gets through its guards (see `commit`).
    const dirtySnap = index.peekDirty();
    report.stale = index.peekStale();
    const commit = (r: ReconcileReport): ReconcileReport => {
      if (!dryRun && !r.stopped) {
        index.clearDirty(dirtySnap);
        index.clearStale(r.stale);
      }
      return finish(r);
    };

    /** Read one note and bring its document in line. Returns the hash for the caller's bookkeeping. */
    const refresh = async (v: Readable, p: string, onNew?: (hash: string) => string | undefined): Promise<void> => {
      const note = await v.readNote(p);
      const tags = noteTags(note.frontmatter);
      const domain = noteDomains(note.frontmatter);
      const hash = hashOf(tags, domain, note.body);
      const prev = known.get(p);
      if (prev?.hash === hash && (prev.unembedded === 0 || !canEmbed)) {
        report.unchanged++;
        return;
      }
      if (!prev) {
        const from = onNew?.(hash);
        if (from) {
          if (!dryRun) index.movePath(from, p);
          report.moved++;
          return;
        }
      }
      if (!dryRun) await index.put({ path: p, hash, tags, domain, chunks: chunkNote(note.body), syncedAt }, embedder);
      if (prev) report.replaced++;
      else report.added++;
    };

    if (opts.queued) {
      // Mini-pass: only the queued paths. A path the vault no longer has is dropped from the index.
      for (const p of dirtySnap) {
        report.skipped += safe(p) ? 0 : 1;
        try {
          if (!safe(p)) throw new GoneError();
          await refresh(vault, p);
        } catch (e) {
          if (e instanceof GoneError || /not found/i.test((e as Error).message)) {
            if (known.has(p)) {
              if (!dryRun) index.remove(p);
              report.removed++;
            }
          } else report.failed++;
        }
      }
      report.documents = index.count();
      return commit(report);
    }

    let refs;
    try {
      refs = await vault.walk();
    } catch (e) {
      log.error('vault walk failed; index left untouched', { error: (e as Error).message });
      return finish({ ...report, stopped: 'walk-failed', documents: index.count() });
    }
    const eligible = refs.map((r) => r.path).filter(safe);
    report.skipped = refs.length - eligible.length;
    report.vault = eligible.length;
    if (known.size > 0 && eligible.length < known.size * MIN_WALK_RATIO) {
      log.error('vault walk implausibly short; index left untouched', { vault: eligible.length, indexed: known.size });
      return finish({ ...report, stopped: 'walk-short', documents: index.count() });
    }

    const live = new Set(eligible);
    // Vanished documents by content hash: the pool a new path can claim as its move source.
    const vanished = new Map<string, string>();
    for (const [p, d] of known) if (!live.has(p) && !vanished.has(d.hash)) vanished.set(d.hash, p);
    const claimed = new Set<string>();
    const claim = (hash: string): string | undefined => {
      const from = vanished.get(hash);
      if (from === undefined || claimed.has(from)) return undefined;
      claimed.add(from);
      return from;
    };

    await pool(eligible, async (p) => {
      try {
        await refresh(vault, p, claim);
      } catch {
        report.failed++; // unreadable now: keep whatever the index holds, retry next run
      }
    });

    const goneAll = [...known.keys()].filter((p) => !live.has(p) && !claimed.has(p));
    // A note that became private/unsafe leaves the index regardless of the cap; only the rest is capped.
    const gone = goneAll.filter((p) => safe(p));
    const forced = goneAll.filter((p) => !safe(p));
    for (const p of forced) {
      if (!dryRun) index.remove(p);
      report.removed++;
    }
    const cap = Math.max(1, Math.floor(known.size * MAX_REMOVE_RATIO));
    if (gone.length > cap && !opts.force) {
      report.stopped = 'prune-guard';
      report.held = gone.length;
      log.error('prune guard: removals held back', { wanted: gone.length, allowed: cap, indexed: known.size });
    } else {
      for (const p of gone) {
        if (!dryRun) index.remove(p);
        report.removed++;
      }
    }
    report.documents = dryRun ? known.size - report.removed : index.count();
    return commit(report);
  } finally {
    running.delete(index);
  }
}

class GoneError extends Error {}

function finish(report: ReconcileReport): ReconcileReport {
  log.info('vault index reconciled', { ...report });
  return report;
}

/**
 * Write hint: the brain just wrote these vault paths, so refresh them soon (debounced) instead of
 * waiting for the nightly reconcile. A hint only shortens the delay; the nightly run is the guarantee.
 */
export function hintVaultWrite(ctx: ServerContext, ...paths: string[]): void {
  try {
    const index = ctx.memory?.index;
    if (!index) return;
    for (const p of paths) index.markDirty(p);
    clearTimeout(timers.get(index));
    const run = bound.get(index) ?? ctx;
    const t = setTimeout(() => {
      reconcileIndex(run, { queued: true }).catch((e: unknown) =>
        log.warn('hinted index refresh failed', { error: (e as Error).message }),
      );
    }, HINT_DELAY_MS);
    t.unref();
    timers.set(index, t);
  } catch (e) {
    log.warn('index write hint failed', { error: (e as Error).message }); // never fail a completed write
  }
}
