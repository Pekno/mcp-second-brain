import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { loadJson, saveJson } from './types.js';
import type { Job, JobResult } from './types.js';
import { fetchReels } from '../ig.js';
import type { Reel } from '../ig.js';
import { transcribeVideo } from '../transcribe.js';
import type { Exec } from '../transcribe.js';
import { cutStill } from '../still.js';
import type { ClaudeAuth } from '../claude.js';
import { noteBasename, reelBody } from '../note.js';
import { loadSummaryPrompt, openVeille } from '../veille.js';
import type { VaultClient } from '../vault.js';
import type { RunnerConfig } from '../config.js';

export { BOOKMARKS_TOPIC } from '../veille.js';

/**
 * Job #1: saved Instagram reels → conventions-compliant vault notes.
 * fetch (python/instagrapi) → transcribe (whisper.cpp) → summarize+title (claude -p,
 * subscription) → PUT the mp4 via the Obsidian REST API, the note through the brain's `create_note`
 * (the brain stamps the conventions frontmatter). The brain is a precondition: a run without it
 * fails up front, and a reel that fails while the brain is down is retried next cycle. Summary,
 * note write and run loop are the veille's shared ones (../veille.ts).
 *
 * Crash-safety contract (same as the original script): a reel's pk lands in
 * processed.json ONLY after the mp4 PUT and `create_note` both succeed — any failure leaves it queued for the
 * next cycle. A reel whose mp4 is already in the vault is never fetched again, whatever
 * processed.json says. The vault layout is flat (`{folder}/{date}_{slug}.md` + `{folder}/media/`)
 * because the server's listFolder is non-recursive.
 */

export function instagramBookmarksJob(
  cfg: RunnerConfig,
  vault: VaultClient,
  auth: ClaudeAuth,
  fetchImpl: typeof fetch = fetch,
  exec?: Exec,
): Job {
  const processedFile = path.join(cfg.STATE_DIR, 'processed.json');
  const skipFile = path.join(cfg.STATE_DIR, 'skip.json');
  const pendingFile = path.join(cfg.STATE_DIR, 'pending.json');
  const stagingDir = path.join(cfg.STATE_DIR, 'staging');
  const mediaFolder = `${cfg.VAULT_FOLDER}/media`;

  type Veille = Awaited<ReturnType<typeof openVeille>>;

  async function processReel(reel: Reel, template: string, pending: Set<string>, veille: Veille): Promise<string> {
    const transcript = await transcribeVideo(reel.file, stagingDir, cfg.MODELS_DIR, cfg.WHISPER_MODEL);
    const summary = await veille.summarize(template, { kind: 'Instagram reel', caption: reel.caption, transcript });
    const title = await veille.title(summary.body);
    const saved = new Date().toISOString().slice(0, 10);

    // Media first: the note links to it, so the link never dangles. media/ is also the import
    // index (see run), so the code stays `pending` until the note has landed too — an mp4 whose
    // note PUT failed must not count as imported, or the reel would be skipped for good.
    pending.add(reel.code);
    await saveJson(pendingFile, [...pending]);
    await vault.putBinary(`${mediaFolder}/${reel.code}.mp4`, await fs.readFile(reel.file));
    // A poster for the veille grid. Best effort: a missing still must never fail (or re-queue) the reel.
    const stillFile = path.join(stagingDir, `${reel.code}.jpg`);
    try {
      await cutStill(reel.file, stillFile, exec);
      await vault.putBinary(`${mediaFolder}/${reel.code}.jpg`, await fs.readFile(stillFile));
    } catch (e) {
      log.warn('still failed, reel imported without a poster', { code: reel.code, error: (e as Error).message });
    } finally {
      await fs.unlink(stillFile).catch(() => {});
    }
    const notePath = await veille.write({
      title: noteBasename(saved, title, reel.code),
      clash: reel.code,
      source: `https://www.instagram.com/reel/${reel.code}/`,
      author: reel.author,
      saved,
      summary,
      body: reelBody({ code: reel.code, title, body: summary.body, transcript }),
    });
    pending.delete(reel.code);
    await saveJson(pendingFile, [...pending]);
    return notePath;
  }

  return {
    id: 'instagram-bookmarks',
    description: `saved reels → Obsidian notes · every ${cfg.INTERVAL_MINUTES % 60 === 0 ? `${cfg.INTERVAL_MINUTES / 60}h` : `${cfg.INTERVAL_MINUTES}min`}`,
    intervalMinutes: cfg.INTERVAL_MINUTES,
    jitterMinutes: cfg.JITTER_MINUTES,
    async run(): Promise<JobResult> {
      const veille = await openVeille(cfg, vault, auth, fetchImpl, 'reel');
      const template = await loadSummaryPrompt('summarize.md');
      await fs.mkdir(stagingDir, { recursive: true });
      const processed = await loadJson<string[]>(processedFile, []);
      // Idempotence: the vault's media folder (one `{code}.mp4` per imported reel) is the durable
      // index. processed.json lives on the state volume, and losing it once re-imported every
      // reel as a second note. A failed listing throws on purpose: without the index, a run
      // could only guess. shortcut: a code left pending AND a lost state volume together leave
      // an mp4 without a note that is skipped for good — add a note check if that ever happens.
      const pending = new Set(await loadJson<string[]>(pendingFile, []));
      const imported = (await vault.list(mediaFolder))
        .filter((f) => f.endsWith('.mp4'))
        .map((f) => f.slice(0, -'.mp4'.length))
        .filter((code) => !pending.has(code));
      await saveJson(skipFile, [...processed, ...imported]); // pks + codes: the helper tests both

      const reels = await fetchReels(cfg, stagingDir, skipFile);
      log.info('reels fetched', { count: reels.length });

      if (reels.length > 0) await veille.prepare();
      const done = new Set(processed);
      return veille.run(reels, (reel) => reel.code, async (reel) => {
        try {
          const notePath = await processReel(reel, template, pending, veille);
          done.add(reel.pk);
          await saveJson(processedFile, [...done].sort()); // after each success — crash-safe
          return notePath;
        } finally {
          await fs.unlink(reel.file).catch(() => {});
        }
      });
    },
  };
}
