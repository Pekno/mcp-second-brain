import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { AsyncResource } from 'node:async_hooks';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { log } from './log.js';

const execFileP = promisify(execFile);

/**
 * Local, free transcription: ffmpeg extracts 16 kHz mono PCM from the reel mp4, then
 * whisper.cpp (via @fugood/whisper.node — prebuilt binaries, no node-gyp) transcribes it.
 * The ggml model (~466 MB for `small`) is downloaded once into MODELS_DIR (a volume).
 * `language: 'auto'` handles the FR/EN mix of the saved feed.
 */

const MODEL_BASE_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

export async function ensureModel(modelsDir: string, model: string): Promise<string> {
  const file = path.join(modelsDir, `ggml-${model}.bin`);
  try {
    await fs.access(file);
    return file;
  } catch {
    /* download below */
  }
  await fs.mkdir(modelsDir, { recursive: true });
  const url = `${MODEL_BASE_URL}/ggml-${model}.bin`;
  log.info('downloading whisper model', { model, url });
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`model download failed (${res.status})`);
  const tmp = `${file}.tmp`;
  await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), createWriteStream(tmp));
  await fs.rename(tmp, file);
  log.info('whisper model ready', { file });
  return file;
}

// One whisper context per process — model load is the expensive part, keep it warm.
type WhisperContext = {
  transcribeFile(
    file: string,
    options: Record<string, unknown>,
  ): { promise: Promise<{ result?: string; segments?: Array<{ text: string }> }> };
};
let context: WhisperContext | null = null;

async function getContext(modelFile: string): Promise<WhisperContext> {
  if (context) return context;
  // Lazy import: the native addon only exists on the container's platform; unit tests never load it.
  const { initWhisper } = (await import('@fugood/whisper.node')) as unknown as {
    initWhisper(opts: { filePath: string; useGpu?: boolean }): Promise<WhisperContext>;
  };
  context = await initWhisper({ filePath: modelFile, useGpu: false });
  return context;
}

// Two jobs can transcribe at once (reels, YouTube) and share the one context, and the model
// download behind it: one file at a time.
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
  modelsDir: string,
  model: string,
  exec: Exec = execFileP,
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
    const res = await oneAtATime(async () => {
      const ctx = await getContext(await ensureModel(modelsDir, model));
      // Logged once whisper really starts (another job's file may be ahead), then every 10 %: a long
      // video takes many minutes, and these lines are what the Jobs screen shows of a running job.
      log.info('whisper started', { file, minutes });
      const started = Date.now();
      let shown = 0;
      // Bound to this run: the addon calls back from its own thread, outside the job's log capture.
      const onProgress = AsyncResource.bind((progress: number) => {
        const step = Math.floor(progress / 10) * 10;
        if (step <= shown || step >= 100) return;
        shown = step;
        log.info('whisper running', { file, done: `${step} %`, minutes });
      });
      const out = await ctx.transcribeFile(wav, { language: 'auto', temperature: 0, onProgress }).promise;
      log.info('whisper done', { file, minutes, seconds: Math.round((Date.now() - started) / 1000) });
      return out;
    });
    const text = res.result ?? res.segments?.map((s) => s.text).join('') ?? '';
    return text.trim();
  } finally {
    await fs.unlink(wav).catch(() => {});
  }
}
