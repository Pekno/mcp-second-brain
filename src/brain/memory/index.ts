import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Chunk } from './chunk.js';
import { MODEL_ID, MODEL_REVISION, type Embedder } from './embedder.js';
import { log } from '../logging.js';

/** Inlined (not a .sql file): tsc does not copy non-TS files into dist. */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS documents (
  path TEXT PRIMARY KEY, hash TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', domain TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, heading TEXT NOT NULL,
  hash TEXT NOT NULL, text TEXT NOT NULL, vector BLOB
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, tokenize = "unicode61 remove_diacritics 2");
`;

export interface IndexDoc {
  path: string;
  /** Hash of the whole note (change detection for the sync). */
  hash: string;
  tags: string[];
  /** Frontmatter `domain` slugs; absent = none. */
  domain?: string[];
  chunks: Chunk[];
  syncedAt: string;
}

/** Route slice: a note matches when it sits under `folder` OR carries `tag` OR names the topic in `domain`. */
export interface IndexFilter {
  folder?: string;
  tag?: string;
  domain?: string;
}

export interface ChunkHit {
  id: number;
  path: string;
  heading: string;
  score: number;
}

/** Copy a blob into an aligned Float32Array (a pooled Buffer's offset need not be a multiple of 4). */
export function toFloat32(b: Buffer): Float32Array {
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength - (b.byteLength % 4)));
}

export class MemoryIndex {
  private readonly db: Database.Database;
  // In-memory only (never persisted): paths to refresh at the next reconcile, and how many stale hits search saw.
  private readonly dirty = new Set<string>();
  private stale = 0;

  /** `model` names the embedding model whose vectors this file holds; a different one wipes the vectors. */
  constructor(file: string, model = `${MODEL_ID}@${MODEL_REVISION}`) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA_SQL);
    // An index built before `domain` existed: add the column; the sync's hash covers domain, so every note is re-put once.
    const cols = (this.db.prepare('PRAGMA table_info(documents)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('domain')) this.db.exec("ALTER TABLE documents ADD COLUMN domain TEXT NOT NULL DEFAULT '[]'");
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'model'").get() as { value: string } | undefined;
    if (row?.value !== model) {
      // vectors from another model are meaningless: drop them, the next sync re-embeds every chunk
      if (row) this.db.prepare('UPDATE chunks SET vector = NULL').run();
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('model', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(model);
    }
  }

  /** Queue a path for the next reconcile (a write hint, or search found its row stale). */
  markDirty(path: string): void {
    this.dirty.add(path);
  }

  peekDirty(): string[] {
    return [...this.dirty];
  }

  /** Drop paths a finished run handled (ones queued meanwhile stay). */
  clearDirty(paths: string[]): void {
    for (const p of paths) this.dirty.delete(p);
  }

  /** Search dropped a vanished note or found a moved heading: queue the path and count it for the drift report. */
  noteStale(path: string): void {
    this.dirty.add(path);
    this.stale++;
  }

  peekStale(): number {
    return this.stale;
  }

  clearStale(n: number): void {
    this.stale = Math.max(0, this.stale - n);
  }

  /** A note moved in the vault: rewrite its path, keep its chunks and vectors (no re-embedding). */
  movePath(from: string, to: string): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE chunks SET path = ? WHERE path = ?').run(to, from);
      this.db.prepare('UPDATE documents SET path = ? WHERE path = ?').run(to, from);
    })();
  }

  close(): void {
    this.db.close();
  }

  count(): number {
    return (this.db.prepare('SELECT count(*) AS n FROM documents').get() as { n: number }).n;
  }

  /** Every indexed note: path, whole-note hash, and how many chunks still lack a vector. */
  list(): { path: string; hash: string; unembedded: number }[] {
    return this.db
      .prepare(
        `SELECT d.path, d.hash, (SELECT count(*) FROM chunks c WHERE c.path = d.path AND c.vector IS NULL) AS unembedded
         FROM documents d`,
      )
      .all() as { path: string; hash: string; unembedded: number }[];
  }

  /**
   * Replace a note's chunks. Only chunks whose hash is new are embedded; the rest keep their stored
   * vector. Without an embedder (or when it fails) new chunks are stored keyword-only.
   */
  async put(doc: IndexDoc, embedder?: Embedder): Promise<void> {
    const old = new Map<string, Buffer | null>();
    for (const r of this.db.prepare('SELECT hash, vector FROM chunks WHERE path = ?').all(doc.path) as {
      hash: string;
      vector: Buffer | null;
    }[]) {
      if (r.vector) old.set(r.hash, r.vector);
    }
    const fresh = doc.chunks.filter((c) => !old.has(c.hash));
    const vectors = new Map<string, Buffer>();
    if (fresh.length && embedder) {
      try {
        const unique = [...new Map(fresh.map((c) => [c.hash, c])).values()];
        const vecs = await embedder.embed(
          unique.map((c) => (c.headingPath ? `${c.headingPath}\n${c.text}` : c.text)),
          'passage',
        );
        unique.forEach((c, i) => {
          const v = vecs[i];
          if (v) vectors.set(c.hash, Buffer.from(v.buffer, v.byteOffset, v.byteLength));
        });
      } catch (e) {
        // keyword-only for this note; list() reports it as unembedded so a later sync retries
        log.warn('embedding failed; note indexed keyword-only', { path: doc.path, error: (e as Error).message });
      }
    }
    const delFts = this.db.prepare('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE path = ?)');
    const delChunks = this.db.prepare('DELETE FROM chunks WHERE path = ?');
    const insChunk = this.db.prepare('INSERT INTO chunks (path, heading, hash, text, vector) VALUES (?, ?, ?, ?, ?)');
    const insFts = this.db.prepare('INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)');
    const upsertDoc = this.db.prepare(
      `INSERT INTO documents (path, hash, tags, domain, synced_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, tags = excluded.tags, domain = excluded.domain, synced_at = excluded.synced_at`,
    );
    this.db.transaction(() => {
      delFts.run(doc.path);
      delChunks.run(doc.path);
      for (const c of doc.chunks) {
        const info = insChunk.run(doc.path, c.heading, c.hash, c.text, vectors.get(c.hash) ?? old.get(c.hash) ?? null);
        insFts.run(info.lastInsertRowid, c.headingPath ? `${c.headingPath}\n${c.text}` : c.text);
      }
      upsertDoc.run(doc.path, doc.hash, JSON.stringify(doc.tags), JSON.stringify(doc.domain ?? []), doc.syncedAt);
    })();
  }

  /** Tags and domain a note was indexed with; undefined when it is not indexed. */
  meta(path: string): { tags: string[]; domain: string[] } | undefined {
    const r = this.db.prepare('SELECT tags, domain FROM documents WHERE path = ?').get(path) as { tags: string; domain: string } | undefined;
    return r ? { tags: JSON.parse(r.tags) as string[], domain: JSON.parse(r.domain) as string[] } : undefined;
  }

  remove(path: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE path = ?)').run(path);
      this.db.prepare('DELETE FROM chunks WHERE path = ?').run(path);
      this.db.prepare('DELETE FROM documents WHERE path = ?').run(path);
    })();
  }

  private where(filter: IndexFilter): { sql: string; args: string[] } {
    const parts: string[] = [];
    const args: string[] = [];
    if (filter.folder) {
      // substr compare, not LIKE: folder names may contain % and _
      const prefix = `${filter.folder.replace(/\/+$/, '')}/`;
      parts.push('substr(c.path, 1, ?) = ?');
      args.push(String(prefix.length), prefix);
    }
    if (filter.tag) {
      parts.push('EXISTS (SELECT 1 FROM documents d, json_each(d.tags) j WHERE d.path = c.path AND j.value = ?)');
      args.push(filter.tag);
    }
    if (filter.domain) {
      parts.push('EXISTS (SELECT 1 FROM documents d, json_each(d.domain) j WHERE d.path = c.path AND j.value = ?)');
      args.push(filter.domain);
    }
    return { sql: parts.length ? `(${parts.join(' OR ')})` : '1', args };
  }

  /** BM25-ranked chunks. The query is reduced to its words (OR-ed), so free text never breaks FTS syntax. */
  searchKeyword(query: string, filter: IndexFilter, k: number): ChunkHit[] {
    const words = query.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (!words.length) return [];
    const match = words.map((w) => `"${w}"`).join(' OR ');
    const w = this.where(filter);
    return (
      this.db
        .prepare(
          `SELECT c.id, c.path, c.heading, -f.rank AS score FROM chunks_fts f JOIN chunks c ON c.id = f.rowid
           WHERE chunks_fts MATCH ? AND ${w.sql} ORDER BY f.rank LIMIT ?`,
        )
        .all(match, ...w.args, k) as ChunkHit[]
    );
  }

  /**
   * Notes nearest to `path` by cosine over note-level vectors (the normalized mean of a note's chunk
   * vectors, computed on the fly). Empty when the note has no vectors. Brute force.
   */
  similarNotes(path: string, k: number): { path: string; score: number }[] {
    const sums = new Map<string, Float32Array>();
    const rows = this.db.prepare('SELECT path, vector FROM chunks WHERE vector IS NOT NULL ORDER BY path, id').iterate() as IterableIterator<{
      path: string;
      vector: Buffer;
    }>;
    for (const r of rows) {
      const v = toFloat32(r.vector);
      const s = sums.get(r.path);
      if (!s) sums.set(r.path, Float32Array.from(v));
      else if (s.length === v.length) for (let i = 0; i < v.length; i++) s[i]! += v[i]!;
    }
    const anchor = sums.get(path);
    if (!anchor) return [];
    const norm = (v: Float32Array): number => {
      let s = 0;
      for (let i = 0; i < v.length; i++) s += v[i]! * v[i]!;
      return Math.sqrt(s) || 1;
    };
    const na = norm(anchor);
    const out: { path: string; score: number }[] = [];
    for (const [p, v] of sums) {
      if (p === path || v.length !== anchor.length) continue;
      let dot = 0;
      for (let i = 0; i < v.length; i++) dot += v[i]! * anchor[i]!;
      out.push({ path: p, score: dot / (na * norm(v)) });
    }
    return out.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, k);
  }

  /** Brute-force cosine (vectors are unit-length, so a dot product) over the filtered chunks. */
  searchVector(vec: Float32Array, filter: IndexFilter, k: number): ChunkHit[] {
    const w = this.where(filter);
    const rows = this.db
      .prepare(`SELECT c.id, c.path, c.heading, c.vector FROM chunks c WHERE c.vector IS NOT NULL AND ${w.sql}`)
      .iterate(...w.args) as IterableIterator<{ id: number; path: string; heading: string; vector: Buffer }>;
    const hits: ChunkHit[] = [];
    for (const r of rows) {
      const v = toFloat32(r.vector);
      if (v.length !== vec.length) continue;
      let dot = 0;
      for (let i = 0; i < v.length; i++) dot += v[i]! * vec[i]!;
      hits.push({ id: r.id, path: r.path, heading: r.heading, score: dot });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, k);
  }
}
