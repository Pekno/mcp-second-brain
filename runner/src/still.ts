import { execFile } from 'node:child_process';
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

/**
 * One poster frame (480 px wide JPEG) about a third into the video — past the usual black first
 * frame / title card. Duration comes from ffprobe; any probe trouble falls back to 1 s. Throws when
 * ffmpeg fails: callers decide that a missing still must never fail a reel.
 */
export async function cutStill(videoFile: string, outFile: string, exec: Exec = execFileP): Promise<void> {
  let at = 1;
  try {
    const { stdout } = await exec(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', videoFile],
      { timeout: 30_000 },
    );
    const seconds = Number.parseFloat(stdout.trim());
    if (Number.isFinite(seconds) && seconds > 0) at = seconds / 3;
  } catch {
    /* keep the 1 s fallback */
  }
  await ffmpeg(['-ss', at.toFixed(2), '-i', videoFile, '-vf', 'scale=480:-2', '-frames:v', '1', '-q:v', '4', outFile], exec);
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
