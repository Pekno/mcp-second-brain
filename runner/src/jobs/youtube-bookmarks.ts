import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { loadJson, saveJson } from './types.js';
import type { Job, JobResult } from './types.js';
import { transcribeVideo } from '../transcribe.js';
import type { Exec } from '../transcribe.js';
import type { ClaudeAuth } from '../claude.js';
import { noteBasename, veilleBody } from '../note.js';
import { loadSummaryPrompt, openVeille } from '../veille.js';
import { captionText, captionUrl, downloadAudio, listPlaylist, videoInfo, videoUrl } from '../youtube.js';
import type { Video } from '../youtube.js';
import type { VaultClient } from '../vault.js';
import type { RunnerConfig } from '../config.js';

/**
 * A YouTube playlist's videos and shorts → veille notes, next to the reels. The video stays on
 * YouTube: the note keeps its thumbnail (`media/yt-{id}.jpg`), a link and the transcript. The
 * transcript is YouTube's own captions; a video without any goes through whisper when it is short.
 *
 * Idempotence, as for reels: the thumbnail in media/ is the import index (trashing a note leaves
 * it there), and an id stays `pending` from the thumbnail PUT until its note has landed.
 */

/**
 * shortcut: only the first 30,000 characters of a transcript (about half an hour of speech) are
 * summarized and kept, which also holds the prompt under Linux's 128 KB limit for one argument;
 * summarize in parts if long videos matter.
 */
const TRANSCRIPT_MAX = 30_000;
const DESCRIPTION_MAX = 5_000;
/** Without captions, whisper transcribes the audio — only up to this length, the NAS CPU is slow. */
const WHISPER_MAX_SECONDS = 600;

export function youtubeBookmarksJob(
  cfg: RunnerConfig,
  vault: VaultClient,
  auth: ClaudeAuth,
  fetchImpl: typeof fetch = fetch,
  /** YouTube's caption and thumbnail hosts, apart from `fetchImpl` (the brain's): tests answer the two differently. */
  http: typeof fetch = fetch,
  exec?: Exec,
): Job {
  const pendingFile = path.join(cfg.STATE_DIR, 'youtube-pending.json');
  const stagingDir = path.join(cfg.STATE_DIR, 'staging');
  const mediaFolder = `${cfg.VAULT_FOLDER}/media`;

  /** YouTube's captions, else whisper on a short video, else '' (the summary then comes from title and description). */
  async function transcriptOf(id: string, video: Video): Promise<string> {
    const url = captionUrl(video);
    if (url) {
      try {
        const res = await http(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = captionText(await res.json());
        if (text) return text;
      } catch (e) {
        log.warn('captions unreadable, trying whisper', { id, error: (e as Error).message });
      }
    }
    if (!video.duration || video.duration > WHISPER_MAX_SECONDS) return '';
    // Best effort: the audio is what YouTube refuses first (bot checks, restricted videos), and a
    // video that can never be heard must still be imported, not retried forever.
    let audio: string | undefined;
    try {
      audio = await downloadAudio(cfg, id, stagingDir, exec);
      return await transcribeVideo(audio, stagingDir, cfg.MODELS_DIR, cfg.WHISPER_MODEL);
    } catch (e) {
      log.warn('no transcript, summary from title and description', { id, error: (e as Error).message });
      return '';
    } finally {
      if (audio) await fs.unlink(audio).catch(() => {});
    }
  }

  /** The largest thumbnail YouTube has: `maxresdefault` exists for HD uploads only, `hqdefault` always. */
  async function thumbnail(id: string): Promise<Uint8Array> {
    for (const size of ['maxresdefault', 'hqdefault']) {
      const res = await http(`https://i.ytimg.com/vi/${id}/${size}.jpg`);
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
    }
    throw new Error(`no thumbnail for video ${id}`);
  }

  return {
    id: 'youtube-bookmarks',
    description: `YouTube playlist → Obsidian notes · every ${cfg.INTERVAL_MINUTES % 60 === 0 ? `${cfg.INTERVAL_MINUTES / 60}h` : `${cfg.INTERVAL_MINUTES}min`}`,
    intervalMinutes: cfg.INTERVAL_MINUTES,
    jitterMinutes: cfg.JITTER_MINUTES,
    async run(): Promise<JobResult> {
      const veille = await openVeille(cfg, vault, auth, fetchImpl, 'video');
      const template = await loadSummaryPrompt('summarize.md');
      await fs.mkdir(stagingDir, { recursive: true });
      const pending = new Set(await loadJson<string[]>(pendingFile, []));
      // A failed listing throws on purpose: without the index, a run could only guess.
      const imported = new Set(
        (await vault.list(mediaFolder))
          .map((f) => /^yt-([\w-]{11})\.jpg$/.exec(f)?.[1])
          .filter((id): id is string => id !== undefined && !pending.has(id)),
      );
      const ids = (await listPlaylist(cfg, cfg.YOUTUBE_PLAYLIST, exec)).filter((id) => !imported.has(id)).slice(0, cfg.SCAN_AMOUNT);
      log.info('new videos', { count: ids.length });

      if (ids.length > 0) await veille.prepare();
      return veille.run(ids, (id) => id, async (id) => {
        const video = await videoInfo(cfg, id, exec);
        // The title becomes the note's H1: it must not open a wikilink.
        const title = (video.title ?? '').replace(/\[\[|\]\]/g, '').trim();
        const transcript = (await transcriptOf(id, video)).slice(0, TRANSCRIPT_MAX);
        const summary = await veille.summarize(template, {
          kind: 'YouTube video',
          caption: `${title}\n\n${(video.description ?? '').slice(0, DESCRIPTION_MAX)}`.trim(),
          transcript,
        });
        const saved = new Date().toISOString().slice(0, 10);

        pending.add(id);
        await saveJson(pendingFile, [...pending]);
        await vault.putBinary(`${mediaFolder}/yt-${id}.jpg`, await thumbnail(id));
        const notePath = await veille.write({
          title: noteBasename(saved, title, id),
          clash: id,
          source: videoUrl(id),
          author: video.channel ?? video.uploader ?? '',
          saved,
          summary,
          body: veilleBody({ title, body: summary.body, source: `![[yt-${id}.jpg]]\n\n${videoUrl(id)}`, transcript }),
        });
        pending.delete(id);
        await saveJson(pendingFile, [...pending]);
        return notePath;
      });
    },
  };
}
