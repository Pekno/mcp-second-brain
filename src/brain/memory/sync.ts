import { createHash } from 'node:crypto';
import type { ServerContext } from '../context.js';
import { isSafeVaultPath } from '../security.js';
import { log } from '../logging.js';
import { chunkNote } from './chunk.js';

const CONCURRENCY = 6;

export interface SyncReport {
  indexed: number;
  unchanged: number;
  removed: number;
  skipped: number;
  failed: number;
}

/** Frontmatter `tags` as strings (same reading as the adapter's route check). */
const tagsOf = (fm: Record<string, unknown>): string[] => (Array.isArray(fm.tags) ? fm.tags.map(String) : []);

/**
 * Bring the index in line with the vault: index new/changed notes (only changed chunks are
 * re-embedded), drop notes that are gone. Never indexes a path the vault gate refuses (`_Private/`).
 * Minimal on purpose: prune guards, move detection and a drift report slot in around `plan` later.
 */
export async function rebuildIndex(ctx: ServerContext): Promise<SyncReport> {
  const { memory } = ctx;
  const vault = ctx.registry.readable('obsidian');
  const report: SyncReport = { indexed: 0, unchanged: 0, removed: 0, skipped: 0, failed: 0 };
  if (!memory || !vault) return report;

  const refs = await vault.walk();
  const paths = refs.map((r) => r.path);
  const safe = paths.filter((p) => isSafeVaultPath(p, ctx.config.VAULT_PRIVATE_PREFIX));
  report.skipped = paths.length - safe.length;

  const known = new Map(memory.index.list().map((d) => [d.path, d]));
  const canEmbed = memory.embedder ? await memory.embedder.available() : false;
  const queue = [...safe];
  const worker = async (): Promise<void> => {
    for (let p = queue.shift(); p !== undefined; p = queue.shift()) {
      try {
        const note = await vault.readNote(p);
        const tags = tagsOf(note.frontmatter);
        const hash = createHash('sha256').update(JSON.stringify(tags)).update('\0').update(note.body).digest('hex');
        const prev = known.get(p);
        if (prev?.hash === hash && (prev.unembedded === 0 || !canEmbed)) {
          report.unchanged++;
          continue;
        }
        await memory.index.put(
          { path: p, hash, tags, chunks: chunkNote(note.body), syncedAt: ctx.now() },
          canEmbed ? memory.embedder : undefined,
        );
        report.indexed++;
      } catch {
        report.failed++; // unreadable now: keep whatever the index holds, retry next sync
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // An empty listing with a populated index means the vault was unreachable, not emptied: keep the index.
  if (safe.length > 0) {
    const live = new Set(safe);
    for (const path of known.keys()) {
      if (!live.has(path)) {
        memory.index.remove(path);
        report.removed++;
      }
    }
  }
  log.info('vault index synced', { ...report, documents: memory.index.count() });
  return report;
}
