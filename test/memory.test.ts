import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chunkNote, MAX_CHUNK_CHARS } from '../src/brain/memory/chunk.js';
import { MemoryIndex, toFloat32 } from '../src/brain/memory/index.js';
import { fuse } from '../src/brain/memory/search.js';
import { rebuildIndex } from '../src/brain/memory/sync.js';
import type { Embedder } from '../src/brain/memory/embedder.js';
import { ObsidianAdapter, type FetchLike } from '../src/brain/adapters/obsidian.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { loadConfig } from '../src/brain/config.js';
import { buildContext } from '../src/mcp/server.js';
import { scopeContext, type ServerContext } from '../src/brain/context.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { searchKnowledge } from '../src/brain/routing/engine.js';

/** Deterministic bag-of-words embedder over 32 hashed buckets; counts texts embedded. */
class FakeEmbedder implements Embedder {
  embedded = 0;
  constructor(private readonly up = true) {}
  async available(): Promise<boolean> {
    return this.up;
  }
  async embed(texts: string[]): Promise<Float32Array[]> {
    if (!this.up) throw new Error('down');
    this.embedded += texts.length;
    return texts.map((t) => {
      const v = new Float32Array(32);
      for (const w of t.toLowerCase().match(/[a-zàâçéèêëîïôûù]+/g) ?? []) {
        let h = 0;
        for (const c of w) h = (h * 31 + c.charCodeAt(0)) % 32;
        v[h]! += 1;
      }
      const n = Math.hypot(...v) || 1;
      return v.map((x) => x / n);
    });
  }
}

const doc = (path: string, body: string, tags: string[] = []) => ({
  path,
  hash: `h:${body}`,
  tags,
  chunks: chunkNote(body),
  syncedAt: '2026-01-01T00:00:00Z',
});

describe('chunkNote', () => {
  it('splits by heading with a heading path and sha256', () => {
    const c = chunkNote('intro text\n\n# A\nalpha\n\n## B\nbeta\n\n# C\ngamma');
    expect(c.map((x) => x.headingPath)).toEqual(['', 'A', 'A > B', 'C']);
    expect(c[2]?.heading).toBe('B');
    expect(c[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
  });
  it('splits an oversize section on paragraph boundaries', () => {
    const para = 'x'.repeat(1200);
    const c = chunkNote(`# Big\n${para}\n\n${para}\n\n${para}`);
    expect(c.length).toBeGreaterThan(1);
    expect(c.every((x) => x.text.length <= MAX_CHUNK_CHARS)).toBe(true);
  });
  it('handles CRLF and ignores # inside fences; skips empty and code-only sections', () => {
    const c = chunkNote('# A\r\nreal text\r\n```\r\n# not a heading\r\n```\r\n# Empty\r\n# Code\r\n```\r\nonly code\r\n```\r\n');
    expect(c.map((x) => x.heading)).toEqual(['A']);
    expect(c[0]?.text).not.toContain('\r');
  });
});

describe('MemoryIndex', () => {
  it('put / list / remove, re-embedding only changed chunks', async () => {
    const idx = new MemoryIndex(':memory:');
    const emb = new FakeEmbedder();
    await idx.put(doc('A/n.md', '# One\nfirst\n\n# Two\nsecond'), emb);
    expect(emb.embedded).toBe(2);
    await idx.put(doc('A/n.md', '# One\nfirst\n\n# Two\nsecond changed'), emb);
    expect(emb.embedded).toBe(3); // only "Two" re-embedded
    expect(idx.list()).toEqual([{ path: 'A/n.md', hash: 'h:# One\nfirst\n\n# Two\nsecond changed', unembedded: 0 }]);
    idx.remove('A/n.md');
    expect(idx.count()).toBe(0);
    expect(idx.searchKeyword('first', {}, 5)).toEqual([]);
  });
  it('folds accents in keyword search', async () => {
    const idx = new MemoryIndex(':memory:');
    await idx.put(doc('a.md', '# Chauffage\nla chaudière est en panne'));
    expect(idx.searchKeyword('chaudiere', {}, 5)[0]?.path).toBe('a.md');
    expect(idx.searchKeyword('"; DROP', {}, 5)).toEqual([]); // free text never breaks FTS syntax
  });
  it('filters by folder prefix and tag (either matches), for keyword and vector', async () => {
    const idx = new MemoryIndex(':memory:');
    const emb = new FakeEmbedder();
    await idx.put(doc('House/a.md', 'boiler repair'), emb);
    await idx.put(doc('Misc/b.md', 'boiler manual', ['house']), emb);
    await idx.put(doc('Other/c.md', 'boiler fan'), emb);
    const paths = (f: object) => idx.searchKeyword('boiler', f, 10).map((h) => h.path).sort();
    expect(paths({ folder: 'House' })).toEqual(['House/a.md']);
    expect(paths({ tag: 'house' })).toEqual(['Misc/b.md']);
    expect(paths({ folder: 'House', tag: 'house' })).toEqual(['House/a.md', 'Misc/b.md']);
    const [q] = await emb.embed(['boiler']);
    expect(idx.searchVector(q!, { folder: 'House/' }, 10).map((h) => h.path)).toEqual(['House/a.md']);
    expect(idx.searchVector(q!, {}, 10)).toHaveLength(3);
  });
  it('stores keyword-only when the embedder is down, and reports it as unembedded', async () => {
    const idx = new MemoryIndex(':memory:');
    await idx.put(doc('a.md', '# T\nhello'), new FakeEmbedder(false));
    expect(idx.list()[0]?.unembedded).toBe(1);
    expect(idx.searchKeyword('hello', {}, 5)).toHaveLength(1);
  });
});

describe('fuse (RRF)', () => {
  it('rewards notes found by several lists and keeps the first chunk heading', () => {
    const out = fuse(
      [
        [{ path: 'a', heading: 'H1' }, { path: 'b', heading: 'H2' }],
        [{ path: 'b', heading: 'H3' }, { path: 'a', heading: 'H4' }, { path: 'a', heading: 'dup' }],
        [{ path: 'c' }, { path: 'b' }],
      ],
      10,
    );
    expect(out.map((c) => c.path)).toEqual(['b', 'a', 'c']);
    expect(out[0]?.heading).toBe('H2');
    expect(out[0]?.score).toBeCloseTo(1 / 62 + 1 / 61 + 1 / 62);
  });
});

// ── adapter + sync ────────────────────────────────────────────────────────────
const note = (body: string, fm = '') => `---\n${fm}---\n\n${body}`;

function vaultFetch(files: Map<string, string>, plugin: string[] = []): FetchLike {
  return async (url) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path.startsWith('/search/simple')) {
      return new Response(JSON.stringify(plugin.map((filename) => ({ filename, score: 1, matches: [{ context: 'PLUGIN' }] }))));
    }
    if (path.endsWith('/')) {
      const root = path.replace('/vault/', '').replace(/^\/vault\/?/, '');
      const names = new Set<string>();
      for (const f of files.keys()) {
        if (!f.startsWith(root)) continue;
        const rest = f.slice(root.length);
        names.add(rest.includes('/') ? `${rest.split('/')[0]}/` : rest);
      }
      return new Response(JSON.stringify({ files: [...names] }));
    }
    const f = files.get(path.replace(/^\/vault\//, ''));
    return f === undefined ? new Response('', { status: 404 }) : new Response(f);
  };
}

function setup(files: Map<string, string>, embedder: Embedder = new FakeEmbedder(), plugin: string[] = []) {
  const index = new MemoryIndex(':memory:');
  const adapter = new ObsidianAdapter({
    baseUrl: 'http://x',
    apiKey: 'k',
    fetchImpl: vaultFetch(files, plugin),
    now: () => '2026-06-01T00:00:00Z',
    index,
    embedder,
  });
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const ctx = {
    config: loadConfig({ OBSIDIAN_API_KEY: 'k' }).config,
    registry,
    now: () => '2026-06-01T00:00:00Z',
    memory: { index, embedder },
  } as unknown as ServerContext;
  return { index, adapter, ctx };
}

describe('rebuildIndex', () => {
  it('indexes the vault, never _Private/, and drops notes that vanished', async () => {
    const files = new Map([
      ['House/boiler.md', note('# Boiler\nla chaudière')],
      ['_Private/secret.md', note('# S\npassword stuff')],
      ['Misc/x.md', note('# X\nsomething', 'tags:\n  - t1\n')],
    ]);
    const { index, ctx } = setup(files);
    const r = await rebuildIndex(ctx);
    expect(r).toMatchObject({ indexed: 2, skipped: 1, removed: 0 });
    expect(index.list().map((d) => d.path).sort()).toEqual(['House/boiler.md', 'Misc/x.md']);
    expect(index.searchKeyword('password', {}, 5)).toEqual([]);

    files.delete('Misc/x.md');
    const r2 = await rebuildIndex(ctx);
    expect(r2).toMatchObject({ indexed: 0, unchanged: 1, removed: 1 });
  });
});

describe('ObsidianAdapter.search with an index', () => {
  const files = () =>
    new Map([
      ['House/boiler.md', note('# Intro\nhello\n\n# Panne\nla chaudière fuit depuis hier', 'status: active\n')],
      ['Misc/gone.md', note('# Panne\nchaudière vanished')],
      ['Other/old.md', note('# Panne\nchaudière old', 'status: archived\n')],
    ]);

  it('verifies on read: drops vanished notes, quotes the vault text for the matched heading', async () => {
    const f = files();
    const { index, adapter, ctx } = setup(f);
    await rebuildIndex(ctx);
    f.delete('Misc/gone.md');
    f.set('House/boiler.md', note('# Intro\nhello\n\n# Panne\nTEXTE ACTUEL de la panne')); // edited since indexing
    const hits = await adapter.search('chaudiere panne', {}, 5);
    expect(index.count()).toBe(3);
    expect(hits.map((h) => h.uri)).not.toContain('Misc/gone.md');
    const boiler = hits.find((h) => h.uri === 'House/boiler.md');
    expect(boiler?.source).toBe('obsidian');
    expect(boiler?.excerpt).toContain('TEXTE ACTUEL');
    expect(boiler?.excerpt).not.toContain('chaudière fuit');
  });

  it('respects the route folder and still marks stale notes', async () => {
    const { adapter, ctx } = setup(files());
    await rebuildIndex(ctx);
    expect((await adapter.search('chaudiere', { folder: 'House' }, 5)).map((h) => h.uri)).toEqual(['House/boiler.md']);
    const all = await adapter.search('chaudiere', {}, 5);
    expect(all.find((h) => h.uri === 'Other/old.md')?.meta).toMatchObject({ stale: true });
  });

  it('keeps plugin-only hits in the fusion', async () => {
    const f = files();
    f.set('Misc/phrase.md', note('# P\nexact phrase'));
    const { adapter, ctx } = setup(f, new FakeEmbedder(), ['Misc/phrase.md']);
    await rebuildIndex(ctx);
    expect((await adapter.search('zzz', {}, 5)).map((h) => h.uri)).toContain('Misc/phrase.md');
  });

  it('falls back to keyword-only when the embedder is unavailable', async () => {
    const { adapter, ctx } = setup(files(), new FakeEmbedder(false));
    await rebuildIndex(ctx);
    const hits = await adapter.search('chaudiere', { folder: 'House' }, 5);
    expect(hits.map((h) => h.uri)).toEqual(['House/boiler.md']);
  });

  it('with an empty index behaves like the plugin search (plugin excerpt)', async () => {
    const f = files();
    const { adapter } = setup(f, new FakeEmbedder(), ['House/boiler.md']);
    const hits = await adapter.search('x', {}, 5);
    expect(hits.map((h) => [h.uri, h.excerpt])).toEqual([['House/boiler.md', 'PLUGIN']]);
  });
});

describe('buildContext', () => {
  it('opens no index when MEMORY_SEARCH is off', () => {
    const dir = mkdtempSync(join(tmpdir(), 'brain-mem-'));
    const ctx = buildContext(loadConfig({ OBSIDIAN_API_KEY: 'k', DATA_DIR: dir }));
    expect(ctx.memory).toBeUndefined();
    expect(existsSync(join(dir, 'memory.db'))).toBe(false);
    ctx.store.close();
  });
  it('parses MEMORY_SEARCH', () => {
    expect(loadConfig({ MEMORY_SEARCH: 'true' }).config.MEMORY_SEARCH).toBe(true);
    expect(loadConfig({}).config.MEMORY_SEARCH).toBe(false);
  });
});

describe('hardening', () => {
  it('never returns a _Private/ hit: plugin result, or an indexed note since moved there (index on and off)', async () => {
    const f = new Map([
      ['House/a.md', note('# Panne\nchaudière')],
      ['Misc/m.md', note('# Panne\nchaudière movable')],
    ]);
    const plugin = ['_Private/p.md', 'House/a.md', '../x.md'];
    f.set('_Private/p.md', note('# P\nchaudière secrète'));
    const off = new ObsidianAdapter({ baseUrl: 'http://x', apiKey: 'k', fetchImpl: vaultFetch(f, plugin) });
    expect((await off.search('chaudiere', {}, 10)).map((h) => h.uri)).toEqual(['House/a.md']);

    const { adapter, index, ctx } = setup(f, new FakeEmbedder(), plugin);
    await rebuildIndex(ctx);
    expect((await adapter.search('chaudiere', {}, 10)).map((h) => h.uri).sort()).toEqual(['House/a.md', 'Misc/m.md']);
    // moved into _Private/ after indexing: the stale row is still there
    f.set('_Private/m.md', f.get('Misc/m.md')!);
    f.delete('Misc/m.md');
    await index.put(doc('_Private/m.md', '# Panne\nchaudière movable'));
    const uris = (await adapter.search('chaudiere', {}, 10)).map((h) => h.uri);
    expect(uris).not.toContain('_Private/m.md');
    expect(uris).not.toContain('Misc/m.md');
  });

  it('indexes tags as the adapter reads them, so tag routes match (#tag, mixed case)', async () => {
    const f = new Map([
      ['Out/a.md', note('# A\nboiler', 'tags:\n  - "#House"\n')],
      ['Out/b.md', note('# B\nboiler', 'tags:\n  - House\n')],
    ]);
    const { adapter, index, ctx } = setup(f);
    await rebuildIndex(ctx);
    expect(index.searchKeyword('boiler', { tag: '#House' }, 5).map((h) => h.path)).toEqual(['Out/a.md']);
    expect((await adapter.search('boiler', { tag: 'House' }, 5)).map((h) => h.uri)).toEqual(['Out/b.md']);
  });

  it('wipes vectors when the model changes, so the next sync re-embeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'brain-mem-'));
    const file = join(dir, 'memory.db');
    const a = new MemoryIndex(file, 'm@1');
    await a.put(doc('a.md', '# T\nhello'), new FakeEmbedder());
    expect(a.list()[0]?.unembedded).toBe(0);
    a.close();
    const same = new MemoryIndex(file, 'm@1');
    expect(same.list()[0]?.unembedded).toBe(0);
    same.close();
    const b = new MemoryIndex(file, 'm@2');
    expect(b.list()[0]?.unembedded).toBe(1);
    expect(b.searchKeyword('hello', {}, 5)).toHaveLength(1);
    b.close();
  });

  it('reads vectors from a non-aligned Buffer', () => {
    const src = Float32Array.from([0.5, -1, 2]);
    const big = Buffer.alloc(src.byteLength + 1);
    Buffer.from(src.buffer).copy(big, 1);
    const unaligned = big.subarray(1);
    expect(unaligned.byteOffset % 4).not.toBe(0);
    expect([...toFloat32(unaligned)]).toEqual([0.5, -1, 2]);
  });

  it('never throws on FTS syntax characters', async () => {
    const idx = new MemoryIndex(':memory:');
    await idx.put(doc('a.md', '# T\nnear the boiler - fine'));
    for (const q of ['"', 'a "b', '*', 'boiler*', '-boiler', 'NEAR', 'NEAR(a b)', 'title:boiler', 'a AND', '(', "o'clock"]) {
      expect(() => idx.searchKeyword(q, {}, 5)).not.toThrow();
    }
    expect(idx.searchKeyword('NEAR', {}, 5)).toHaveLength(1); // plain word, not an operator
  });

  it('a scoped context with an index returns nothing outside the route', async () => {
    const f = new Map([
      ['House/a.md', note('# Panne\nchaudière house')],
      ['Family/b.md', note('# Panne\nchaudière family')],
    ]);
    const { adapter, ctx } = setup(f);
    await rebuildIndex(ctx);
    const store = new TopicStore(':memory:', ctx.registry);
    store.createTopic({ slug: 'house', label: 'House', sensitivity: 'normal', tags: [], sources: { obsidian: { folder: 'House' } } }, 'now');
    store.createTopic({ slug: 'family', label: 'Family', sensitivity: 'normal', tags: [], sources: { obsidian: { folder: 'Family' } } }, 'now');
    const scoped = scopeContext({ ...ctx, store }, ['house']);
    void adapter;
    for (const topic of [undefined, 'house', 'family']) {
      const r = await searchKnowledge(scoped, 'chaudiere', topic, 10);
      expect(r.hits.map((h) => h.uri).filter((u) => !u.startsWith('House/'))).toEqual([]);
    }
  });

  it('honours a custom private prefix on plugin hits and indexed notes', async () => {
    const f = new Map([
      ['House/a.md', note('# Panne\nchaudière')],
      ['Secret/s.md', note('# Panne\nchaudière secrète')],
    ]);
    const index = new MemoryIndex(':memory:');
    const adapter = new ObsidianAdapter({
      baseUrl: 'http://x',
      apiKey: 'k',
      fetchImpl: vaultFetch(f, ['Secret/s.md', 'House/a.md']),
      index,
      embedder: new FakeEmbedder(),
      privatePrefix: 'Secret/',
    });
    await index.put(doc('Secret/s.md', '# Panne\nchaudière secrète'));
    await index.put(doc('House/a.md', '# Panne\nchaudière'));
    expect((await adapter.search('chaudiere', {}, 10)).map((h) => h.uri)).toEqual(['House/a.md']);
    const off = new ObsidianAdapter({ baseUrl: 'http://x', apiKey: 'k', fetchImpl: vaultFetch(f, ['Secret/s.md']), privatePrefix: 'Secret/' });
    expect(await off.search('chaudiere', {}, 10)).toEqual([]);
  });
});
