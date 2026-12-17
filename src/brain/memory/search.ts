import type { ChunkHit, IndexFilter, MemoryIndex } from './index.js';
import type { Embedder } from './embedder.js';
import { log } from '../logging.js';

export const RRF_K = 60;

export interface Candidate {
  path: string;
  /** Leaf heading of the best chunk ('' when only the plugin list found the note). */
  heading: string;
  score: number;
}

/** A ranked list of chunk hits, or of bare paths (the plugin's keyword search). */
type Ranked = { path: string; heading?: string }[];

/** Reciprocal-rank fusion at note level: a note counts once per list (its best-ranked chunk), best chunk wins. */
export function fuse(lists: Ranked[], limit: number): Candidate[] {
  const acc = new Map<string, Candidate>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((h, i) => {
      if (seen.has(h.path)) return;
      seen.add(h.path);
      const cur = acc.get(h.path) ?? { path: h.path, heading: '', score: 0 };
      cur.score += 1 / (RRF_K + i + 1);
      // lists are given best-source first, so the first chunk list to see a note names its heading
      if (cur.heading === '' && h.heading) cur.heading = h.heading;
      acc.set(h.path, cur);
    });
  }
  return [...acc.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

export interface HybridInput {
  index: MemoryIndex;
  embedder?: Embedder;
  query: string;
  filter: IndexFilter;
  /** The Local REST API's `/search/simple/` result paths, best first — kept so exact-phrase behaviour is never lost. */
  plugin: string[];
  limit: number;
}

/** Vector order first (so its heading wins), then FTS5, then the plugin list; fused by RRF. */
export async function hybridSearch(inp: HybridInput): Promise<Candidate[]> {
  const pool = Math.max(inp.limit * 4, 20);
  let vector: ChunkHit[] = [];
  if (inp.embedder && (await inp.embedder.available())) {
    try {
      const [q] = await inp.embedder.embed([inp.query], 'query');
      if (q) vector = inp.index.searchVector(q, inp.filter, pool);
    } catch (e) {
      log.warn('query embedding failed; keyword-only', { error: (e as Error).message });
    }
  }
  const keyword = inp.index.searchKeyword(inp.query, inp.filter, pool);
  return fuse([vector, keyword, inp.plugin.map((path) => ({ path }))], inp.limit * 2);
}
