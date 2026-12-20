import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { RunnerConfig } from './config.js';
import { log } from './log.js';

const execFileP = promisify(execFile);

/**
 * Local, free transcription: ffmpeg extracts 16 kHz mono PCM, then whisper transcribes it through
 * helpers/whisper_transcribe.py (faster-whisper). Not the whisper.cpp addon (@fugood/whisper.node)
 * any more: its prebuilt Linux binary ran on one core without AVX, about 9 times the audio's length
 * on a NAS, and its faster release stops with "Illegal instruction" on a CPU without AVX-512.
 * faster-whisper picks the CPU's instruction set when it starts. The model (~480 MB for `small`)
 * is downloaded once into MODELS_DIR (a volume); the language is detected (FR/EN mix of the feed).
 */

type Cfg = Pick<RunnerConfig, 'PYTHON_BIN' | 'MODELS_DIR' | 'WHISPER_MODEL'>;

/** Whisper on one wav: `onProgress` (0 to 100) as it advances, then the text. Injectable so tests need no Python. */
export type Whisper = (cfg: Cfg, wav: string, onProgress: (percent: number) => void) => Promise<string>;

// shortcut: one Python process per file, so the model is loaded again each time (a few seconds); keep one helper running if a run of many short reels spends most of its time loading.
const runWhisper: Whisper = (cfg, wav, onProgress) =>
  new Promise((resolve, reject) => {
    // The CPUs this container may really use (a CPU limit counts), 8 at most.
    const threads = Math.min(8, os.availableParallelism());
    const child = spawn(
      cfg.PYTHON_BIN,
      [path.resolve('helpers/whisper_transcribe.py'), wav, '--model', cfg.WHISPER_MODEL, '--models', cfg.MODELS_DIR, '--threads', String(threads)],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let text: string | undefined;
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const msg = JSON.parse(line) as { progress?: unknown; text?: unknown };
        if (typeof msg.progress === 'number') onProgress(msg.progress);
        if (typeof msg.text === 'string') text = msg.text;
      } catch {
        /* a library's own print, not the helper's */
      }
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0 && text !== undefined) return resolve(text);
      // No exit code means a signal ended it, and SIGKILL is what the kernel sends a container over its memory limit.
      const how = signal ? `killed by ${signal}${signal === 'SIGKILL' ? ', out of memory?' : ''}` : `exit ${code}`;
      const tail = stderr.split('\n').map((l) => l.trim()).filter(Boolean).slice(-2).join(' | ');
      reject(new Error(`whisper failed (${how}): ${(tail || 'no output').slice(0, 500)}`));
    });
  });

// Two jobs can transcribe at once (reels, YouTube): one file at a time, whisper takes every CPU it is given.
let whisperQueue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const next = whisperQueue.then(fn);
  whisperQueue = next.catch(() => {});
  return next;
}

/** Runs a binary, rejecting on a non-zero exit. Injectable so tests need no ffmpeg. */
export type Exec = (file: string, args: string[], opts: { timeout: number }) => Promise<{ stdout: string }>;

/** Some reels are video-only (silent clip, or music stripped by Instagram). */
export async function hasAudioStream(videoPath: string, exec: Exec = execFileP): Promise<boolean> {
  const { stdout } = await exec(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', videoPath],
    { timeout: 30_000 },
  );
  return stdout.trim() !== '';
}

/**
 * mp4 → text; '' when there is nothing to hear. `workDir` holds the intermediate wav (caller
 * cleans its staging dir).
 */
export async function transcribeVideo(
  videoPath: string,
  workDir: string,
  cfg: Cfg,
  exec: Exec = execFileP,
  whisper: Whisper = runWhisper,
): Promise<string> {
  // ffmpeg exits non-zero on a video-only file, which would leave the reel failing every cycle.
  if (!(await hasAudioStream(videoPath, exec))) {
    log.info('reel has no audio track, skipping transcription', { file: path.basename(videoPath) });
    return '';
  }
  const wav = path.join(workDir, `${path.parse(videoPath).name}.wav`);
  // -loglevel error: stderr ends up in the failure alert, so keep the build banner out of it.
  await exec(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav],
    { timeout: 600_000 }, // hours of audio when whisper replaces a long video's captions
  );
  try {
    const file = path.basename(videoPath);
    // 16 kHz mono 16-bit: 32,000 bytes a second.
    const minutes = Math.round((await fs.stat(wav)).size / 32_000 / 6) / 10;
    const text = await oneAtATime(async () => {
      // Logged once whisper really starts (another job's file may be ahead), then every 5 % with the
      // time left at the pace so far: these lines are what the Jobs screen shows of a running job.
      log.info('whisper started', { file, minutes });
      const started = Date.now();
      let shown = 0;
      const out = await whisper(cfg, wav, (percent) => {
        const step = Math.floor(percent / 5) * 5;
        if (step <= shown || step >= 100) return;
        shown = step;
        const left = Math.round((((Date.now() - started) / 60_000) * (100 - percent)) / percent);
        log.info('whisper running', { file, done: `${step} %`, minutes, left: `${left} min` });
      });
      log.info('whisper done', { file, minutes, seconds: Math.round((Date.now() - started) / 1000) });
      return out;
    });
    return text.trim();
  } finally {
    await fs.unlink(wav).catch(() => {});
  }
}
