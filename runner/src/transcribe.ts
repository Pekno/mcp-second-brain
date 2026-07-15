import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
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

/** mp4 → text. `workDir` holds the intermediate wav (caller cleans its staging dir). */
export async function transcribeVideo(
  videoPath: string,
  workDir: string,
  modelsDir: string,
  model: string,
): Promise<string> {
  const wav = path.join(workDir, `${path.parse(videoPath).name}.wav`);
  await execFileP('ffmpeg', ['-y', '-i', videoPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], {
    timeout: 120_000,
  });
  try {
    const ctx = await getContext(await ensureModel(modelsDir, model));
    const { promise } = ctx.transcribeFile(wav, { language: 'auto', temperature: 0 });
    const res = await promise;
    const text = res.result ?? res.segments?.map((s) => s.text).join('') ?? '';
    return text.trim();
  } finally {
    await fs.unlink(wav).catch(() => {});
  }
}
