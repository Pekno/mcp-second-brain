import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Exec } from './transcribe.js';

const execFileP = promisify(execFile);

/**
 * One ffmpeg run. execFile's own message is the command line plus stderr, and an ffmpeg that crashes
 * prints nothing: the error says first how it ended (signal or exit code), so a log line cut short
 * still tells. An ffmpeg that never started (ENOENT) keeps its own error.
 */
async function ffmpeg(args: string[], exec: Exec): Promise<void> {
  try {
    await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { timeout: 60_000 });
  } catch (e) {
    const { killed, signal, code, stderr } = e as { killed?: boolean; signal?: unknown; code?: unknown; stderr?: unknown };
    const how = killed ? 'stopped after 60 s' : signal ? `killed by ${String(signal)}` : typeof code === 'number' ? `exit code ${code}` : undefined;
    if (!how) throw e;
    throw new Error(`ffmpeg ${how}: ${String(stderr ?? '').trim() || 'no error output'}`);
  }
}

/** A video's length in seconds, from ffprobe; undefined on any probe trouble. */
export async function videoSeconds(videoFile: string, exec: Exec = execFileP): Promise<number | undefined> {
  try {
    const { stdout } = await exec(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', videoFile],
      { timeout: 30_000 },
    );
    const seconds = Number.parseFloat(stdout.trim());
    return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One poster frame (480 px wide JPEG) about a third into the video — past the usual black first
 * frame / title card. Duration comes from ffprobe; any probe trouble falls back to 1 s. Throws when
 * ffmpeg fails: callers decide that a missing still must never fail a reel.
 */
export async function cutStill(videoFile: string, outFile: string, exec: Exec = execFileP): Promise<void> {
  const seconds = await videoSeconds(videoFile, exec);
  const at = seconds ? seconds / 3 : 1;
  await ffmpeg(['-ss', at.toFixed(2), '-i', videoFile, '-vf', 'scale=480:-2', '-frames:v', '1', '-q:v', '4', outFile], exec);
}

/** Frames cut for a look at a video: about one every 3 s, 12 at most (a longer video gets them further apart). */
const FRAME_EVERY_SECONDS = 3;
const FRAMES_MAX = 12;

/**
 * A frame fits in 1280 × 1280 and is never enlarged: 720 × 1280 for a vertical video, 1280 × 720
 * for a wide one, which cost Claude the same. At 720 px wide, the terminal text of a wide screen
 * recording was too small to read.
 */
const FRAME_SCALE = "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2";

/**
 * Frames spread over the whole video, for Claude to read what is written on screen: JPEGs written
 * to `dir` as `frame-01.jpg`… in order. Returns their names. Each is taken in the middle of its
 * slice of the video, so never the black first frame; a video of unknown length gives one frame
 * at 1 s. Throws when ffmpeg fails.
 */
export async function cutFrames(videoFile: string, dir: string, exec: Exec = execFileP): Promise<string[]> {
  const seconds = await videoSeconds(videoFile, exec);
  const count = seconds ? Math.min(FRAMES_MAX, Math.ceil(seconds / FRAME_EVERY_SECONDS)) : 1;
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    const at = seconds ? ((i + 0.5) * seconds) / count : 1;
    const name = `frame-${String(i + 1).padStart(2, '0')}.jpg`;
    await ffmpeg(
      ['-ss', at.toFixed(2), '-i', videoFile, '-vf', FRAME_SCALE, '-frames:v', '1', '-q:v', '3', path.join(dir, name)],
      exec,
    );
    names.push(name);
  }
  return names;
}

/**
 * Per frame: transparency flattened onto white, then one frame that stands for the first ones.
 * The overlay keeps its default format: `format=auto` crashes (segfault, no output) the ffmpeg 5.1
 * of the image's Debian, on every picture.
 */
const FLATTEN =
  "[0:v]format=rgba,scale='trunc(min(960,iw)/2)*2':-2,split[fg][box];" +
  '[box]drawbox=c=white:t=fill:replace=1[bg];[bg][fg]overlay,thumbnail=24';

/**
 * A still picture (PNG, JPEG, GIF, WebP) as a JPEG at most 960 px wide, for a veille card.
 * Transparency becomes white, the page a README picture is drawn for; of an animation, a frame
 * typical of its start, not the often empty first one. Throws when ffmpeg fails.
 */
export async function pictureStill(inFile: string, outFile: string, exec: Exec = execFileP): Promise<void> {
  await ffmpeg(['-i', inFile, '-filter_complex', FLATTEN, '-frames:v', '1', '-q:v', '4', outFile], exec);
}
