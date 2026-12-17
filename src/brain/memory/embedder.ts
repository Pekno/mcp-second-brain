import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../logging.js';

/** Turns text into unit vectors. `kind` matters to e5 models (`query: ` / `passage: ` prefixes). */
export interface Embedder {
  /** Resolves false once the model cannot be loaded (logged once); callers then fall back to keyword only. */
  available(): Promise<boolean>;
  embed(texts: string[], kind: 'query' | 'passage'): Promise<Float32Array[]>;
}

export const MODEL_ID = 'Xenova/multilingual-e5-small';
/** Hugging Face commit the Docker image downloads (keep in step with the Dockerfile's MODEL_REVISION). */
export const MODEL_REVISION = '761b726dd34fb83930e26aab4e9ac3899aa1fa78';
const BATCH = 8;

/** `<package root>/models`, found by walking up from this module (where the Docker image puts the model). */
export function defaultModelDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, 'package.json')) && dirname(dir) !== dir) dir = dirname(dir);
  return join(dir, 'models');
}

interface Extractor {
  (texts: string[], opts: { pooling: 'mean'; normalize: boolean }): Promise<{ data: Float32Array; dims: number[] }>;
}

/** multilingual-e5-small (q8, CPU, 384 dims) via transformers.js, loaded lazily and ONLY from a local directory. */
export class TransformersEmbedder implements Embedder {
  private extractor?: Promise<Extractor | null>;

  constructor(private readonly modelDir: string = defaultModelDir()) {}

  private load(): Promise<Extractor | null> {
    this.extractor ??= (async () => {
      try {
        const tf = await import('@huggingface/transformers');
        tf.env.allowRemoteModels = false;
        tf.env.allowLocalModels = true;
        tf.env.localModelPath = this.modelDir;
        const pipe = await tf.pipeline('feature-extraction', MODEL_ID, { dtype: 'q8', device: 'cpu' });
        return pipe as unknown as Extractor;
      } catch (e) {
        log.warn('embedding model unavailable; vault search stays keyword-only', {
          modelDir: this.modelDir,
          error: (e as Error).message,
        });
        return null;
      }
    })();
    return this.extractor;
  }

  async available(): Promise<boolean> {
    return (await this.load()) !== null;
  }

  async embed(texts: string[], kind: 'query' | 'passage'): Promise<Float32Array[]> {
    const ex = await this.load();
    if (!ex) throw new Error('embedding model unavailable');
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = texts.slice(i, i + BATCH).map((t) => `${kind}: ${t}`);
      const { data, dims } = await ex(batch, { pooling: 'mean', normalize: true });
      const d = dims[1] ?? 384;
      for (let j = 0; j < batch.length; j++) out.push(Float32Array.from(data.subarray(j * d, (j + 1) * d)));
    }
    return out;
  }
}
