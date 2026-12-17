import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Exec } from './transcribe.js';

const execFileP = promisify(execFile);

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
  await exec(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-ss', at.toFixed(2), '-i', videoFile, '-vf', 'scale=480:-2', '-frames:v', '1', '-q:v', '4', outFile],
    { timeout: 60_000 },
  );
}
