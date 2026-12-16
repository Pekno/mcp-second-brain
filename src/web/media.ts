import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pipeline } from 'node:stream';
import { pipeline as pipelineP } from 'node:stream/promises';
import { Readable } from 'node:stream';
import type { ServerResponse } from 'node:http';
import { BrainError } from '../brain/gates.js';

/**
 * On-disk cache + byte-range server for vault media. The vault's REST plugin ignores `Range`, so a
 * file is fetched once whole, kept under DATA_DIR/media-cache, and ranges are answered from disk.
 */

export interface MediaCacheOptions {
  dir: string;
  maxBytes?: number;
  ttlMs?: number;
  /** ms clock (injected in tests) */
  now?: () => number;
}

export interface MediaCache {
  /** Path of the cached file for `vaultPath`, fetching through `fetch` when missing or stale. */
  ensure(vaultPath: string, fetch: () => Promise<ReadableStream<Uint8Array> | Uint8Array>): Promise<{ file: string; size: number }>;
}

export function createMediaCache(opts: MediaCacheOptions): MediaCache {
  const maxBytes = opts.maxBytes ?? 300 * 1024 * 1024;
  const ttlMs = opts.ttlMs ?? 24 * 3600_000;
  const now = opts.now ?? Date.now;
  const fetchedAt = new Map<string, number>(); // file → clock ms; absent after a restart → file mtime
  const inflight = new Map<string, Promise<{ file: string; size: number }>>();

  async function evict(keep: string): Promise<void> {
    const entries = await Promise.all(
      (await readdir(opts.dir)).map(async (name) => {
        const file = join(opts.dir, name);
        const s = await stat(file).catch(() => null);
        return s ? { file, size: s.size, mtime: s.mtimeMs } : null;
      }),
    );
    const live = entries.filter((e): e is NonNullable<typeof e> => e !== null && !e.file.endsWith('.part'));
    let total = live.reduce((n, e) => n + e.size, 0);
    for (const e of live.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= maxBytes) break;
      if (e.file === keep) continue;
      await rm(e.file, { force: true });
      fetchedAt.delete(e.file);
      total -= e.size;
    }
  }

  async function load(vaultPath: string, fetch: () => Promise<ReadableStream<Uint8Array> | Uint8Array>) {
    const file = join(opts.dir, createHash('sha256').update(vaultPath).digest('hex') + vaultPath.slice(vaultPath.lastIndexOf('.')));
    const s = await stat(file).catch(() => null);
    if (s) {
      const at = fetchedAt.get(file);
      const age = at !== undefined ? now() - at : Date.now() - s.mtimeMs;
      if (age < ttlMs) return { file, size: s.size };
    }
    const body = await fetch();
    await mkdir(opts.dir, { recursive: true });
    const part = `${file}.part`;
    try {
      // A stream goes to disk as it arrives (a 40 MB video is never held whole in memory).
      if (body instanceof Uint8Array) await writeFile(part, body);
      else await pipelineP(Readable.fromWeb(body as import('node:stream/web').ReadableStream), createWriteStream(part));
      // An empty 200 is a broken file, not media: never cache it.
      if ((await stat(part)).size === 0) throw new BrainError('not_found', 'media is empty');
      await rename(part, file);
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
    fetchedAt.set(file, now());
    await evict(file).catch(() => undefined);
    return { file, size: (await stat(file)).size };
  }

  return {
    ensure(vaultPath, fetch) {
      let p = inflight.get(vaultPath);
      if (!p) {
        p = load(vaultPath, fetch).finally(() => inflight.delete(vaultPath));
        inflight.set(vaultPath, p);
      }
      return p;
    },
  };
}

/** `bytes=a-b` | `a-` | `-n` against `size`: [start,end] inclusive, or null when unsatisfiable/malformed. */
export function parseRange(header: string, size: number): [number, number] | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return null;
    start = Math.max(size - n, 0);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start >= size || start > end ? null : [start, end];
}

export function sendMedia(
  res: ServerResponse,
  file: string,
  size: number,
  type: string,
  rangeHeader: string | undefined,
): void {
  const headers: Record<string, string | number> = {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=3600',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': 'inline',
  };
  let start = 0;
  let end = size - 1;
  if (rangeHeader !== undefined) {
    const r = parseRange(rangeHeader, size);
    if (!r) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
      res.end();
      return;
    }
    [start, end] = r;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(rangeHeader !== undefined ? 206 : 200, headers);
  if (size === 0) return void res.end();
  pipeline(createReadStream(file, { start, end }), res, () => undefined);
}
