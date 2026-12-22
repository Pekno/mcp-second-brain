import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { loadJson, saveJson } from './types.js';
import type { Job, JobResult } from './types.js';
import { transcribeVideo } from '../transcribe.js';
import type { Exec } from '../transcribe.js';
import type { ClaudeAuth } from '../claude.js';
import { noteBasename, veilleBody } from '../note.js';
import { loadSummaryPrompt, noSpeech, openVeille } from '../veille.js';
import type { Veille, VeilleSource } from '../veille.js';
import { captionText, captionUrl, downloadAudio, downloadVideo, listPlaylist, videoInfo, videoUrl } from '../youtube.js';
import type { Video } from '../youtube.js';
import type { VaultClient } from '../vault.js';
import type { RunnerConfig } from '../config.js';

/**
 * A YouTube playlist's videos and shorts → veille notes, next to the reels. The video stays on
 * YouTube: the note keeps its thumbnail (`media/yt-{id}.jpg`), a link and the transcript. The
 * transcript is YouTube's own captions; a video without any goes through whisper when it is short.
 * The note keeps the whole transcript, and a long one is summarized in parts (`veille.summarize`).
 * A short in which nothing is said is downloaded for a look at what it writes on screen (`veille.look`).
 *
 * Idempotence, as for reels: the thumbnail in media/ is the import index (trashing a note leaves
 * it there), and an id stays `pending` from the thumbnail PUT until its note has landed.
 */

const DESCRIPTION_MAX = 5_000;
/** A video that lists no captions goes through whisper only up to this length: the NAS CPU is slow. */
const WHISPER_MAX_SECONDS = 600;
/** A video without speech is looked at up to this length: a short (YouTube allows them three minutes), or a video as short as one. */
const LOOK_MAX_SECONDS = 180;

export function youtubeBookmarksJob(
  cfg: RunnerConfig,
  vault: VaultClient,
  auth: ClaudeAuth,
  fetchImpl: typeof fetch = fetch,
  /** YouTube's caption and thumbnail hosts, apart from `fetchImpl` (the brain's): tests answer the two differently. */
  http: typeof fetch = fetch,
  exec?: Exec,
): Job & VeilleSource {
  const pendingFile = path.join(cfg.STATE_DIR, 'youtube-pending.json');
  const stagingDir = path.join(cfg.STATE_DIR, 'staging');
  const mediaFolder = `${cfg.VAULT_FOLDER}/media`;

  /**
   * YouTube's captions, else whisper on a short video, else '' (the summary then comes from title
   * and description). Captions YouTube lists but does not serve (it answers 429 for hours after too
   * many requests) are not a silent video: whisper replaces them whatever the length, so a refusal
   * that lasts never locks long videos out, and if the audio is refused too the video fails and the
   * next run asks again, instead of a note written without its words.
   */
  async function transcriptOf(id: string, video: Video): Promise<string> {
    const url = captionUrl(video);
    let unread: string | undefined;
    if (url) {
      try {
        const res = await http(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = captionText(await res.json());
        if (text) return text;
      } catch (e) {
        unread = (e as Error).message;
        log.warn('captions unreadable, trying whisper', { id, error: unread });
      }
    }
    // shortcut: a long video is transcribed inside one run (whisper reads it five minutes at a time, nothing is kept between runs); save each piece's text and resume from it if one video takes a NAS an hour or restarts keep losing it.
    if (video.duration && (video.duration <= WHISPER_MAX_SECONDS || unread)) {
      // Best effort: the audio is what YouTube refuses first (bot checks, restricted videos), and a
      // video that lists no captions and can never be heard must still be imported, not retried forever.
      let audio: string | undefined;
      try {
        audio = await downloadAudio(cfg, id, stagingDir, exec);
        return await transcribeVideo(audio, stagingDir, cfg);
      } catch (e) {
        log.warn('no whisper transcript', { id, error: (e as Error).message });
      } finally {
        if (audio) await fs.unlink(audio).catch(() => {});
      }
    }
    if (unread) throw new Error(`YouTube lists captions but did not serve them (${unread}), and whisper could not replace them`);
    return '';
  }

  /**
   * What a short without speech writes on screen, read off its frames; '' for any other video. Best
   * effort like the audio: a download YouTube refuses leaves the summary to the title and description.
   */
  async function onScreen(id: string, video: Video, transcript: string, veille: Veille): Promise<string> {
    if (!video.duration || video.duration > LOOK_MAX_SECONDS || !noSpeech(transcript, video.duration)) return '';
    let file: string;
    try {
      file = await downloadVideo(cfg, id, stagingDir, exec);
    } catch (e) {
      log.warn('video not downloaded, no look at what it shows', { id, error: (e as Error).message });
      return '';
    }
    try {
      return await veille.look('YouTube video', file, exec);
    } finally {
      await fs.unlink(file).catch(() => {});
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

  /** What a video's note is written from, asked of YouTube: its facts, the summary and the note body. */
  async function digest(id: string, veille: Veille, template: string) {
    const video = await videoInfo(cfg, id, exec);
    // The title becomes the note's H1: it must not open a wikilink.
    const title = (video.title ?? '').replace(/\[\[|\]\]/g, '').trim();
    log.info('video found', { id, title, minutes: Math.round((video.duration ?? 0) / 6) / 10 });
    const transcript = await transcriptOf(id, video);
    const onscreen = await onScreen(id, video, transcript, veille);
    const summary = await veille.summarize(template, {
      kind: 'YouTube video',
      caption: `${title}\n\n${(video.description ?? '').slice(0, DESCRIPTION_MAX)}`.trim(),
      onscreen,
      transcript,
    });
    const body = veilleBody({ title, body: summary.body, source: `![[yt-${id}.jpg]]\n\n${videoUrl(id)}`, onscreen, transcript });
    return { video, title, summary, body };
  }

  return {
    id: 'youtube-bookmarks',
    // Only the address the import itself writes (`videoUrl`).
    keyOf: (source) => /^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})$/.exec(source)?.[1],
    async redo(id, veille) {
      await fs.mkdir(stagingDir, { recursive: true });
      return digest(id, veille, await loadSummaryPrompt('summarize.md', cfg.APP_LANGUAGE));
    },
    description: `YouTube playlist → Obsidian notes · every ${cfg.INTERVAL_MINUTES % 60 === 0 ? `${cfg.INTERVAL_MINUTES / 60}h` : `${cfg.INTERVAL_MINUTES}min`}`,
    intervalMinutes: cfg.INTERVAL_MINUTES,
    jitterMinutes: cfg.JITTER_MINUTES,
    async run(): Promise<JobResult> {
      const veille = await openVeille(cfg, vault, auth, fetchImpl, 'video');
      const template = await loadSummaryPrompt('summarize.md', cfg.APP_LANGUAGE);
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
        const { video, title, summary, body } = await digest(id, veille, template);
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
          body,
        });
        pending.delete(id);
        await saveJson(pendingFile, [...pending]);
        return notePath;
      });
    },
  };
}
