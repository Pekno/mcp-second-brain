import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { loadJson, saveJson } from './types.js';
import type { Job, JobItem, JobResult } from './types.js';
import type { RunnerConfig } from '../config.js';
import type { VaultClient } from '../vault.js';
import type { Exec } from '../transcribe.js';
import { cutStill } from '../still.js';

/** At most this many stills per run, so a run stays short; press the job again for the rest. */
export const STILLS_PER_RUN = 60;

/**
 * Manual-only backfill: a poster `media/{code}.jpg` for every reel video that lacks one. It WRITES
 * new files into the vault, so it is never scheduled — it runs only when someone presses it on the
 * dashboard. Idempotent (existing jpgs are skipped), one file at a time.
 */
export function reelStillsJob(cfg: RunnerConfig, vault: VaultClient, exec?: Exec, max = STILLS_PER_RUN): Job {
  const mediaFolder = `${cfg.VAULT_FOLDER}/media`;
  const stagingDir = path.join(cfg.STATE_DIR, 'staging');
  // Codes whose video could not be turned into a still: skipped on later runs so one permanently
  // broken video can't eat the per-run cap forever. Delete the file to retry them.
  const failedFile = path.join(cfg.STATE_DIR, 'stills-failed.json');
  return {
    id: 'reel-stills',
    description: `MANUAL ONLY, never scheduled · writes media/{code}.jpg posters into the vault for reel videos without one (max ${max} per run)`,
    intervalMinutes: 0,
    jitterMinutes: 0,
    manual: true,
    async run(): Promise<JobResult> {
      const files = await vault.list(mediaFolder);
      const have = new Set(files.filter((f) => f.endsWith('.jpg')).map((f) => f.slice(0, -4)));
      const failedBefore = new Set(await loadJson<string[]>(failedFile, []));
      const candidates = files.filter((f) => f.endsWith('.mp4')).map((f) => f.slice(0, -4)).filter((c) => !have.has(c) && /^[\w-]+$/.test(c));
      const todo = candidates.filter((c) => !failedBefore.has(c));
      const skipped = candidates.length - todo.length;
      await fs.mkdir(stagingDir, { recursive: true });
      const itemLog: JobItem[] = [];
      for (const code of todo.slice(0, max)) {
        const started = Date.now();
        const video = path.join(stagingDir, `still-${code}.mp4`);
        const still = path.join(stagingDir, `still-${code}.jpg`);
        try {
          await fs.writeFile(video, await vault.getBinary(`${mediaFolder}/${code}.mp4`));
          await cutStill(video, still, exec);
          await vault.putBinary(`${mediaFolder}/${code}.jpg`, await fs.readFile(still));
          itemLog.push({ key: code, ok: true, ms: Date.now() - started, tokens: 0 });
        } catch (e) {
          log.warn('still failed, skipped from now on', { code, error: (e as Error).message });
          failedBefore.add(code);
          itemLog.push({ key: code, ok: false, error: (e as Error).message, ms: Date.now() - started, tokens: 0 });
        } finally {
          await Promise.all([fs.unlink(video), fs.unlink(still)].map((p) => p.catch(() => {})));
        }
      }
      const failed = itemLog.filter((i) => !i.ok).length;
      if (failed > 0) await saveJson(failedFile, [...failedBefore].sort());
      const left = Math.max(todo.length - itemLog.length, 0);
      return {
        ok: failed === 0,
        items: itemLog.length - failed,
        itemLog,
        message: `${itemLog.length - failed} still(s) written, ${failed} failed, ${skipped} skipped (failed in an earlier run: ${failedBefore.size} known), ${left} left without one`,
      };
    },
  };
}
