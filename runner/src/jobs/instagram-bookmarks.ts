import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { loadJson, saveJson } from './types.js';
import type { Job, JobResult } from './types.js';
import { fetchReels, reelCaption } from '../ig.js';
import type { Reel } from '../ig.js';
import { transcribeVideo } from '../transcribe.js';
import type { Exec } from '../transcribe.js';
import { cutStill, videoSeconds } from '../still.js';
import type { ClaudeAuth } from '../claude.js';
import { noteBasename, reelBody } from '../note.js';
import { loadSummaryPrompt, noSpeech, openVeille } from '../veille.js';
import type { Veille, VeilleSource } from '../veille.js';
import type { VaultClient } from '../vault.js';
import type { RunnerConfig } from '../config.js';

export { BOOKMARKS_TOPIC } from '../veille.js';

/** Posters cut per run for reels that lack one, so a run stays short; the next runs do the rest. */
export const STILLS_PER_RUN = 20;

/**
 * Job #1: saved Instagram reels → conventions-compliant vault notes.
 * fetch (python/instagrapi) → transcribe (whisper) → when nothing is said, a look at what the
 * video writes on screen (`veille.look`) → summarize+title (claude -p,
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
): Job & VeilleSource {
  const processedFile = path.join(cfg.STATE_DIR, 'processed.json');
  const skipFile = path.join(cfg.STATE_DIR, 'skip.json');
  const pendingFile = path.join(cfg.STATE_DIR, 'pending.json');
  const stagingDir = path.join(cfg.STATE_DIR, 'staging');
  const mediaFolder = `${cfg.VAULT_FOLDER}/media`;
  // Codes whose video ffmpeg could not read: skipped from then on, so a broken video is not tried
  // on every run. Delete the file to try them again.
  const unreadableFile = path.join(cfg.STATE_DIR, 'stills-failed.json');

  /**
   * A poster `media/{code}.jpg` for every reel video that has none: a reel imported before posters
   * existed, or whose still failed at import. `files` is the media folder's listing. Never throws;
   * returns what it did, for the run's message, or undefined when every video has its poster.
   */
  async function missingStills(files: string[]): Promise<string | undefined> {
    const have = new Set(files.filter((f) => f.endsWith('.jpg')).map((f) => f.slice(0, -'.jpg'.length)));
    const unreadable = new Set(await loadJson<string[]>(unreadableFile, []));
    const todo = files
      .filter((f) => f.endsWith('.mp4'))
      .map((f) => f.slice(0, -'.mp4'.length))
      .filter((code) => /^[\w-]+$/.test(code) && !have.has(code) && !unreadable.has(code));
    if (todo.length === 0) return undefined;
    let added = 0;
    let refused = 0;
    let lastError = '';
    for (const code of todo.slice(0, STILLS_PER_RUN)) {
      const video = path.join(stagingDir, `still-${code}.mp4`);
      const still = path.join(stagingDir, `still-${code}.jpg`);
      try {
        await fs.writeFile(video, await vault.getBinary(`${mediaFolder}/${code}.mp4`));
        let jpeg: Uint8Array;
        try {
          await cutStill(video, still, exec);
          jpeg = await fs.readFile(still);
        } catch (e) {
          unreadable.add(code);
          await saveJson(unreadableFile, [...unreadable].sort());
          refused++;
          log.warn('video not readable, no poster for it from now on', { code, error: (e as Error).message });
          continue;
        }
        await vault.putBinary(`${mediaFolder}/${code}.jpg`, jpeg);
        added++;
      } catch (e) {
        // The vault, not the video: the rest would fail too, and a later run finds them again.
        lastError = (e as Error).message;
        log.warn('posters stopped, the rest waits for a later run', { code, error: lastError });
        break;
      } finally {
        await Promise.all([fs.unlink(video), fs.unlink(still)].map((p) => p.catch(() => {})));
      }
    }
    const left = todo.length - added - refused;
    const report = [`posters: ${added} added`, refused > 0 && `${refused} video(s) ffmpeg cannot read`, left > 0 && `${left} left for later runs`]
      .filter(Boolean)
      .join(', ');
    return lastError ? `${report} — last error: ${lastError}` : report;
  }

  /**
   * What a reel's note is written from: the transcript of its video `file`, what it writes on screen
   * when nothing is said in it, the summary and a title.
   */
  async function digest(file: string, caption: string, template: string, veille: Veille) {
    const transcript = await transcribeVideo(file, stagingDir, cfg);
    const onscreen = noSpeech(transcript, await videoSeconds(file, exec)) ? await veille.look('Instagram reel', file, exec) : '';
    const summary = await veille.summarize(template, { kind: 'Instagram reel', caption, onscreen, transcript });
    return { transcript, onscreen, summary, title: await veille.title(summary.body) };
  }

  async function processReel(reel: Reel, template: string, pending: Set<string>, veille: Veille): Promise<string> {
    const { transcript, onscreen, summary, title } = await digest(reel.file, reel.caption, template, veille);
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
      body: reelBody({ code: reel.code, title, body: summary.body, onscreen, transcript }),
    });
    pending.delete(reel.code);
    await saveJson(pendingFile, [...pending]);
    return notePath;
  }

  return {
    id: 'instagram-bookmarks',
    // Only the address the import itself writes.
    keyOf: (source) => /^https:\/\/www\.instagram\.com\/reel\/([\w-]+)\/$/.exec(source)?.[1],
    async redo(code, veille) {
      // The note does not keep the caption: Instagram is asked for it again. The video is the vault's own copy.
      const caption = await reelCaption(cfg, code);
      await fs.mkdir(stagingDir, { recursive: true });
      const file = path.join(stagingDir, `again-${code}.mp4`);
      try {
        await fs.writeFile(file, await vault.getBinary(`${mediaFolder}/${code}.mp4`));
        const { transcript, onscreen, summary, title } = await digest(file, caption, await loadSummaryPrompt('summarize.md', cfg.APP_LANGUAGE), veille);
        return { summary, body: reelBody({ code, title, body: summary.body, onscreen, transcript }) };
      } finally {
        await fs.unlink(file).catch(() => {});
      }
    },
    description: `saved reels → Obsidian notes · every ${cfg.INTERVAL_MINUTES % 60 === 0 ? `${cfg.INTERVAL_MINUTES / 60}h` : `${cfg.INTERVAL_MINUTES}min`}`,
    intervalMinutes: cfg.INTERVAL_MINUTES,
    jitterMinutes: cfg.JITTER_MINUTES,
    async run(): Promise<JobResult> {
      const veille = await openVeille(cfg, vault, auth, fetchImpl, 'reel');
      const template = await loadSummaryPrompt('summarize.md', cfg.APP_LANGUAGE);
      await fs.mkdir(stagingDir, { recursive: true });
      const processed = await loadJson<string[]>(processedFile, []);
      // Idempotence: the vault's media folder (one `{code}.mp4` per imported reel) is the durable
      // index. processed.json lives on the state volume, and losing it once re-imported every
      // reel as a second note. A failed listing throws on purpose: without the index, a run
      // could only guess. shortcut: a code left pending AND a lost state volume together leave
      // an mp4 without a note that is skipped for good — add a note check if that ever happens.
      const pending = new Set(await loadJson<string[]>(pendingFile, []));
      const media = await vault.list(mediaFolder);
      const imported = media
        .filter((f) => f.endsWith('.mp4'))
        .map((f) => f.slice(0, -'.mp4'.length))
        .filter((code) => !pending.has(code));
      await saveJson(skipFile, [...processed, ...imported]); // pks + codes: the helper tests both

      // Before the fetch: earlier reels get their poster whether or not Instagram lets this run in.
      const posters = await missingStills(media);
      const reels = await fetchReels(cfg, stagingDir, skipFile);
      log.info('reels fetched', { count: reels.length });

      if (reels.length > 0) await veille.prepare();
      const done = new Set(processed);
      const result = await veille.run(reels, (reel) => reel.code, async (reel) => {
        try {
          const notePath = await processReel(reel, template, pending, veille);
          done.add(reel.pk);
          await saveJson(processedFile, [...done].sort()); // after each success — crash-safe
          return notePath;
        } finally {
          await fs.unlink(reel.file).catch(() => {});
        }
      });
      // A failed run keeps its message as it is: alerts compare it from one run to the next.
      return posters && result.ok ? { ...result, message: posters } : result;
    },
  };
}
