import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { RunnerConfig } from './config.js';
import { log } from './log.js';
import type { Exec } from './transcribe.js';

/**
 * The yt-dlp seam: everything YouTube goes through the `yt-dlp` binary (a playlist's ids, a
 * video's metadata and caption tracks, its audio for whisper, its picture for a look), as ig.ts
 * does for Instagram. A public or unlisted playlist needs no sign-in. Flags checked against yt-dlp
 * 2026.12.12.
 */

const execFileP = promisify(execFile);
/** A video's JSON lists every caption track in ~150 languages: well past execFile's 1 MB default. */
const run: Exec = (file, args, opts) => execFileP(file, args, { ...opts, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' });

/** `--js-runtimes node`: yt-dlp needs a JavaScript runtime for YouTube and only looks for deno by default. */
const JS = ['--js-runtimes', 'node'];
const COMMON = ['--no-warnings', ...JS];

type Cfg = Pick<RunnerConfig, 'YTDLP_BIN'>;

/**
 * execFile's message is the whole command line plus all of stderr; the cause is yt-dlp's own
 * `ERROR:` lines (a verbose run prints a Python traceback after them), else its last lines.
 */
function failure(what: string, e: unknown): Error {
  const err = e as { stderr?: string; killed?: boolean; message: string };
  const lines = (err.stderr ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const errors = lines.filter((l) => l.startsWith('ERROR:'));
  const tail = (errors.length ? errors : lines).slice(-2).join(' | ');
  return new Error(`YouTube ${what} failed${err.killed ? ' (timed out)' : ''}: ${(tail || err.message).slice(0, 500)}`);
}

/**
 * What a verbose yt-dlp run wrote before it failed (its version, the JavaScript runtime, the
 * clients it asked, the format it picked), fit for the job's log: "HTTP Error 403" alone does not
 * say why. Its own lines only (no traceback), and neither a signed URL's query (it holds the
 * caller's address) nor a proxy's password.
 */
function said(e: unknown): string[] {
  return ((e as { stderr?: string }).stderr ?? '')
    .split('\n')
    .filter((l) => /^(\[|WARNING:)/.test(l))
    .slice(-60)
    .map((l) => l.trim().replace(/\?[^\s"']+/g, '?…').replace(/\/\/[^\s/@]+@/g, '//…@').slice(0, 300));
}

export const videoUrl = (id: string): string => `https://www.youtube.com/watch?v=${id}`;

/** The ids of a playlist's videos, in playlist order. `playlist` is a URL or a bare id. */
export async function listPlaylist(cfg: Cfg, playlist: string, exec: Exec = run): Promise<string[]> {
  // An id is made a URL, so a value can never be read as a yt-dlp option.
  const url = /^https?:\/\//.test(playlist) ? playlist : `https://www.youtube.com/playlist?list=${encodeURIComponent(playlist)}`;
  try {
    const { stdout } = await exec(cfg.YTDLP_BIN, [...COMMON, '--flat-playlist', '--print', 'id', url], { timeout: 5 * 60_000 });
    return stdout.split('\n').map((l) => l.trim()).filter((id) => /^[\w-]{11}$/.test(id));
  } catch (e) {
    throw failure('playlist listing', e);
  }
}

const tracks = z.record(z.array(z.object({ ext: z.string().optional(), url: z.string().optional() }))).nullish();
const VideoSchema = z.object({
  title: z.string().nullish(),
  description: z.string().nullish(),
  channel: z.string().nullish(),
  uploader: z.string().nullish(),
  duration: z.number().nullish(),
  language: z.string().nullish(),
  subtitles: tracks,
  automatic_captions: tracks,
});
export type Video = z.infer<typeof VideoSchema>;

export async function videoInfo(cfg: Cfg, id: string, exec: Exec = run): Promise<Video> {
  try {
    const { stdout } = await exec(cfg.YTDLP_BIN, [...COMMON, '-J', '--skip-download', '--no-playlist', videoUrl(id)], { timeout: 2 * 60_000 });
    return VideoSchema.parse(JSON.parse(stdout));
  } catch (e) {
    throw failure('video lookup', e);
  }
}

/**
 * The caption track to read, as its json3 URL: subtitles written in the video's language, else the
 * automatic ones of the original speech (`<lang>-orig`), else any written ones. YouTube also lists
 * an automatic translation per language; those are never picked.
 */
export function captionUrl(v: Video): string | undefined {
  const subs = v.subtitles ?? {};
  const auto = v.automatic_captions ?? {};
  const lang = v.language ?? '';
  const orig = Object.keys(auto).find((k) => k.endsWith('-orig'));
  const written = Object.keys(subs).find((k) => k !== 'live_chat');
  for (const t of [subs[lang], orig ? auto[orig] : undefined, written ? subs[written] : undefined, auto[lang]]) {
    const url = t?.find((f) => f.ext === 'json3')?.url;
    if (url) return url;
  }
  return undefined;
}

/** A json3 caption file as plain text. */
export function captionText(json3: unknown): string {
  const events = (json3 as { events?: { segs?: { utf8?: string }[] }[] } | null)?.events ?? [];
  return events
    .map((e) => (e.segs ?? []).map((s) => s.utf8 ?? '').join(''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** One download, the formats chosen by `select`, written as `output`; returns the file. */
async function download(cfg: Cfg, id: string, what: string, select: string[], output: string, exec: Exec): Promise<string> {
  try {
    const { stdout } = await exec(
      cfg.YTDLP_BIN,
      // Verbose (its lines go to stderr, `--print` keeps stdout for the file): read only when the download fails.
      [...JS, '--verbose', '--no-progress', '--no-playlist', ...select, '-o', output, '--print', 'after_move:filepath', videoUrl(id)],
      { timeout: 10 * 60_000 },
    );
    const file = stdout.trim().split('\n').pop()?.trim();
    if (!file) throw new Error('yt-dlp printed no file');
    return file;
  } catch (e) {
    for (const line of said(e)) log.info('yt-dlp', { line });
    throw failure(`${what} download`, e);
  }
}

/** Download the audio track alone into `dir`; returns the file. For whisper, when a video has no captions. */
export const downloadAudio = (cfg: Cfg, id: string, dir: string, exec: Exec = run): Promise<string> =>
  download(cfg, id, 'audio', ['-f', 'bestaudio/best'], `${dir}/yt-%(id)s.%(ext)s`, exec);

/**
 * Download the picture into `dir`, without sound when YouTube has it apart, at about 720p (`res`
 * is the smaller side, so a vertical short counts by its width); returns the file. For a look at
 * a short without speech. H.264 when YouTube has it: left alone it serves AV1, slow to decode on
 * a NAS and not in every ffmpeg.
 */
export const downloadVideo = (cfg: Cfg, id: string, dir: string, exec: Exec = run): Promise<string> =>
  download(cfg, id, 'video', ['-f', 'bv*/b', '-S', 'res:720,vcodec:h264'], `${dir}/yt-%(id)s-look.%(ext)s`, exec);
