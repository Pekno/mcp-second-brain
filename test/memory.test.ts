import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chunkNote, MAX_CHUNK_CHARS } from '../src/brain/memory/chunk.js';
import { MemoryIndex, toFloat32 } from '../src/brain/memory/index.js';
import { fuse } from '../src/brain/memory/search.js';
import { reconcileIndex, hintVaultWrite, HINT_DELAY_MS } from '../src/brain/memory/sync.js';
import type { Embedder } from '../src/brain/memory/embedder.js';
import { ObsidianAdapter, type FetchLike } from '../src/brain/adapters/obsidian.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { loadConfig } from '../src/brain/config.js';
import { sendDriftAlert, startReconcileScheduler } from '../src/brain/scheduler.js';
import { appendNote } from '../src/brain/core.js';
import { FakeVault } from './fake-vault.js';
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

describe('reconcileIndex', () => {
  it('indexes the vault, never _Private/, and drops notes that vanished', async () => {
    const files = new Map([
      ['House/boiler.md', note('# Boiler\nla chaudière')],
      ['_Private/secret.md', note('# S\npassword stuff')],
      ['Misc/x.md', note('# X\nsomething', 'tags:\n  - t1\n')],
    ]);
    const { index, ctx } = setup(files);
    const r = await reconcileIndex(ctx);
    expect(r).toMatchObject({ added: 2, skipped: 1, removed: 0 });
    expect(index.list().map((d) => d.path).sort()).toEqual(['House/boiler.md', 'Misc/x.md']);
    expect(index.searchKeyword('password', {}, 5)).toEqual([]);

    files.delete('Misc/x.md');
    const r2 = await reconcileIndex(ctx);
    expect(r2).toMatchObject({ added: 0, replaced: 0, unchanged: 1, removed: 1 });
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
    await reconcileIndex(ctx);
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
    await reconcileIndex(ctx);
    expect((await adapter.search('chaudiere', { folder: 'House' }, 5)).map((h) => h.uri)).toEqual(['House/boiler.md']);
    const all = await adapter.search('chaudiere', {}, 5);
    expect(all.find((h) => h.uri === 'Other/old.md')?.meta).toMatchObject({ stale: true });
  });

  it('keeps plugin-only hits in the fusion', async () => {
    const f = files();
    f.set('Misc/phrase.md', note('# P\nexact phrase'));
    const { adapter, ctx } = setup(f, new FakeEmbedder(), ['Misc/phrase.md']);
    await reconcileIndex(ctx);
    expect((await adapter.search('zzz', {}, 5)).map((h) => h.uri)).toContain('Misc/phrase.md');
  });

  it('falls back to keyword-only when the embedder is unavailable', async () => {
    const { adapter, ctx } = setup(files(), new FakeEmbedder(false));
    await reconcileIndex(ctx);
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
    await reconcileIndex(ctx);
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
    await reconcileIndex(ctx);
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
    await reconcileIndex(ctx);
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

// ── reconcile (rec 15) ────────────────────────────────────────────────────────
const vaultOf = (n: number): Map<string, string> =>
  new Map<string, string>(Array.from({ length: n }, (_, i) => [`Notes/n${i}.md`, note(`# T${i}\ncontent number ${i} chaudière`)] as const));

describe('reconcileIndex', () => {
  it('is idempotent: a second run changes nothing', async () => {
    const { ctx, index } = setup(vaultOf(5));
    expect(await reconcileIndex(ctx)).toMatchObject({ added: 5, documents: 5 });
    const embeds = (ctx.memory!.embedder as FakeEmbedder).embedded;
    expect(await reconcileIndex(ctx)).toMatchObject({ added: 0, replaced: 0, moved: 0, removed: 0, failed: 0, unchanged: 5 });
    expect((ctx.memory!.embedder as FakeEmbedder).embedded).toBe(embeds);
    expect(index.count()).toBe(5);
  });

  it('detects a move by content hash and keeps the vectors (no re-embedding)', async () => {
    const f = vaultOf(5);
    const { ctx, index } = setup(f);
    await reconcileIndex(ctx);
    const embeds = (ctx.memory!.embedder as FakeEmbedder).embedded;
    f.set('Archive/n0.md', f.get('Notes/n0.md')!);
    f.delete('Notes/n0.md');
    expect(await reconcileIndex(ctx)).toMatchObject({ moved: 1, added: 0, removed: 0 });
    expect((ctx.memory!.embedder as FakeEmbedder).embedded).toBe(embeds);
    expect(index.list().map((d) => d.path)).toContain('Archive/n0.md');
    expect(index.list().map((d) => d.path)).not.toContain('Notes/n0.md');
    expect(index.searchKeyword('number', { folder: 'Archive' }, 5)).toHaveLength(1);
  });

  it('removes a note that became ineligible (moved into _Private/)', async () => {
    const f = vaultOf(30);
    const { ctx, index } = setup(f);
    await reconcileIndex(ctx);
    f.set('_Private/n1.md', f.get('Notes/n1.md')!);
    f.delete('Notes/n1.md');
    const r = await reconcileIndex(ctx);
    expect(r).toMatchObject({ removed: 1, moved: 0, skipped: 1 });
    expect(index.list().some((d) => d.path.startsWith('_Private/'))).toBe(false);
  });

  it('prune guard: a failed walk touches nothing', async () => {
    const f = vaultOf(10);
    const { ctx, index } = setup(f);
    await reconcileIndex(ctx);
    const reg = new AdapterRegistry();
    const broken = new ObsidianAdapter({
      baseUrl: 'http://x', apiKey: 'k', index, embedder: ctx.memory!.embedder,
      fetchImpl: async () => new Response('boom', { status: 500 }),
    });
    reg.register(broken);
    const r = await reconcileIndex({ ...ctx, registry: reg });
    expect(r.stopped).toBe('walk-failed');
    expect(index.count()).toBe(10);
  });

  it('prune guard: a walk under half the index stops the run', async () => {
    const f = vaultOf(10);
    const { ctx, index } = setup(f);
    await reconcileIndex(ctx);
    for (let i = 0; i < 7; i++) f.delete(`Notes/n${i}.md`);
    f.set('Notes/new.md', note('# N\nbrand new'));
    const r = await reconcileIndex(ctx);
    expect(r.stopped).toBe('walk-short');
    expect(index.count()).toBe(10);
    expect(index.list().some((d) => d.path === 'Notes/new.md')).toBe(false);
  });

  it('prune guard: more than 5% removals need force; dryRun only reports', async () => {
    const f = vaultOf(40);
    const { ctx, index } = setup(f);
    await reconcileIndex(ctx);
    for (let i = 0; i < 5; i++) f.delete(`Notes/n${i}.md`); // 12.5%
    const dry = await reconcileIndex(ctx, { dryRun: true });
    expect(dry).toMatchObject({ held: 5, stopped: 'prune-guard', dryRun: true });
    expect(index.count()).toBe(40);
    const held = await reconcileIndex(ctx);
    expect(held).toMatchObject({ stopped: 'prune-guard', held: 5, removed: 0 });
    expect(index.count()).toBe(40);
    expect(await reconcileIndex(ctx, { force: true })).toMatchObject({ removed: 5, documents: 35 });
    f.delete('Notes/n9.md'); // 1 of 35 is within the cap
    const last = await reconcileIndex(ctx);
    expect(last.removed).toBe(1);
    expect(last.stopped).toBeUndefined();
  });

  it('rebuilds the same documents after the index file is deleted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'brain-mem-'));
    const file = join(dir, 'memory.db');
    const f = vaultOf(6);
    const mk = (idx: MemoryIndex) => {
      const { ctx } = setup(f);
      return { ...ctx, memory: { index: idx, embedder: new FakeEmbedder() } };
    };
    let idx = new MemoryIndex(file);
    await reconcileIndex(mk(idx));
    const before = idx.list().sort((a, b) => a.path.localeCompare(b.path));
    idx.close();
    rmSync(file);
    rmSync(`${file}-wal`, { force: true });
    rmSync(`${file}-shm`, { force: true });
    idx = new MemoryIndex(file);
    expect(idx.count()).toBe(0);
    await reconcileIndex(mk(idx));
    expect(idx.list().sort((a, b) => a.path.localeCompare(b.path))).toEqual(before);
    idx.close();
  });
});

describe('stale queue and write hints', () => {
  it('search queues a vanished note; the queued mini-pass drops it', async () => {
    const f = vaultOf(3);
    const { ctx, adapter, index } = setup(f);
    await reconcileIndex(ctx);
    f.delete('Notes/n1.md');
    await adapter.search('chaudiere', {}, 10);
    const r = await reconcileIndex(ctx, { queued: true });
    expect(r).toMatchObject({ mode: 'queued', removed: 1, stale: 1 });
    expect(index.count()).toBe(2);
  });

  it('a write hint refreshes the note after the debounce, and the hint never reads the whole vault', async () => {
    vi.useFakeTimers();
    try {
      const f = vaultOf(3);
      const { ctx, index } = setup(f);
      await reconcileIndex(ctx);
      f.set('Notes/n0.md', note('# T0\nentirely different text'));
      hintVaultWrite(ctx, 'Notes/n0.md');
      hintVaultWrite(ctx, 'Notes/n0.md'); // debounced into one run
      await vi.advanceTimersByTimeAsync(HINT_DELAY_MS + 10);
      await vi.waitFor(() => expect(index.searchKeyword('different', {}, 5)).toHaveLength(1));
    } finally {
      vi.useRealTimers();
    }
  });

  it('the core note writes queue their path (and no index means no-op)', async () => {
    const index = new MemoryIndex(':memory:');
    const registry = new AdapterRegistry();
    registry.register(new FakeVault() as never);
    const config = loadConfig({ OBSIDIAN_API_KEY: 'k' }).config;
    const ctx = { config, registry, now: () => 'now', memory: { index } } as unknown as ServerContext;
    await appendNote(ctx, { path: 'Notes/a.md', content: 'x' });
    expect(index.peekDirty()).toEqual(['Notes/a.md']);
    index.clearDirty(['Notes/a.md']);
    await appendNote({ ...ctx, memory: undefined } as ServerContext, { path: 'Notes/a.md', content: 'x' });
    expect(index.peekDirty()).toEqual([]);
  });
});

describe('sendDriftAlert', () => {
  const rep = { mode: 'full', dryRun: false, vault: 10, documents: 10, added: 0, replaced: 0, moved: 0, removed: 0, unchanged: 10, skipped: 0, failed: 0, stale: 0 } as const;
  const withNtfy = (url?: string) => ({ config: { NTFY_URL: url } }) as unknown as ServerContext;
  it('pushes only on failures or a guard stop, and is a no-op without NTFY_URL', async () => {
    const calls: string[] = [];
    const f = async (_u: string, init?: RequestInit) => (calls.push(String(init?.body)), new Response('', { status: 200 }));
    expect(await sendDriftAlert(withNtfy('http://n/t'), rep, f)).toBe(false);
    expect(await sendDriftAlert(withNtfy('http://n/t'), { ...rep, failed: 2 }, f)).toBe(true);
    expect(await sendDriftAlert(withNtfy('http://n/t'), { ...rep, stopped: 'prune-guard', held: 7 }, f)).toBe(true);
    expect(await sendDriftAlert(withNtfy(undefined), { ...rep, failed: 2 }, f)).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('prune-guard');
  });
});

describe('reconcile review fixes', () => {
  it('a note moved AND edited is an add plus a remove, not a move', async () => {
    const f = vaultOf(30);
    const { ctx, index } = setup(f);
    await reconcileIndex(ctx);
    f.set('Archive/n0.md', note('# T0\nedited while moving'));
    f.delete('Notes/n0.md');
    expect(await reconcileIndex(ctx)).toMatchObject({ added: 1, removed: 1, moved: 0 });
    expect(index.count()).toBe(30);
  });

  it('two new notes sharing one vanished hash: only one claims the move', async () => {
    const f = vaultOf(30);
    const { ctx } = setup(f);
    await reconcileIndex(ctx);
    const content = f.get('Notes/n0.md')!;
    f.delete('Notes/n0.md');
    f.set('A/copy1.md', content);
    f.set('B/copy2.md', content);
    expect(await reconcileIndex(ctx)).toMatchObject({ moved: 1, added: 1, removed: 0 });
  });

  it('a concurrent call returns busy, and the flag is released after a throw', async () => {
    const { ctx } = setup(vaultOf(3));
    const [a, b] = await Promise.all([reconcileIndex(ctx), reconcileIndex(ctx)]);
    expect([a.stopped, b.stopped].filter((x) => x === 'busy')).toHaveLength(1);
    const boom = { ...ctx, memory: { index: ctx.memory!.index, embedder: { available: async () => { throw new Error('x'); }, embed: async () => [] } } } as ServerContext;
    await expect(reconcileIndex(boom)).rejects.toThrow('x');
    expect((await reconcileIndex(ctx)).stopped).toBeUndefined();
  });

  it('a dry run (or a guard stop) leaves the queues intact; a real run consumes them', async () => {
    const f = vaultOf(10);
    const { ctx, index } = setup(f);
    await reconcileIndex(ctx);
    index.noteStale('Notes/n1.md');
    await reconcileIndex(ctx, { dryRun: true });
    await reconcileIndex(ctx, { dryRun: true, queued: true });
    expect(index.peekDirty()).toEqual(['Notes/n1.md']);
    expect(index.peekStale()).toBe(1);
    for (let i = 0; i < 7; i++) f.delete(`Notes/n${i}.md`);
    expect((await reconcileIndex(ctx)).stopped).toBe('walk-short');
    expect(index.peekDirty()).toEqual(['Notes/n1.md']);
    for (let i = 0; i < 7; i++) f.set(`Notes/n${i}.md`, note(`# T${i}\ncontent number ${i} chaudière`));
    const r = await reconcileIndex(ctx);
    expect(r.stale).toBe(1);
    expect(index.peekDirty()).toEqual([]);
    expect(index.peekStale()).toBe(0);
  });

  it('private removals above the cap still happen without force', async () => {
    const { ctx, index } = setup(vaultOf(40));
    await reconcileIndex(ctx);
    for (let i = 0; i < 6; i++) await index.put(doc(`_Private/old${i}.md`, `# X\nold ${i}`));
    const r = await reconcileIndex(ctx);
    expect(r.removed).toBe(6);
    expect(r.stopped).toBeUndefined();
    expect(index.count()).toBe(40);
  });

  it('startReconcileScheduler is a no-op without memory and fires at 03:30', async () => {
    vi.useFakeTimers();
    try {
      startReconcileScheduler({ config: {} } as unknown as ServerContext);
      expect(vi.getTimerCount()).toBe(0);
      vi.setSystemTime(new Date(2026, 0, 5, 3, 0, 0));
      const { ctx, index } = setup(vaultOf(3));
      startReconcileScheduler(ctx);
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      expect(index.count()).toBe(0);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await vi.waitFor(() => expect(index.count()).toBe(3));
    } finally {
      vi.useRealTimers();
    }
  });

  it('several hints lead to one run', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, index } = setup(vaultOf(3));
      await reconcileIndex(ctx);
      const peek = vi.spyOn(index, 'peekDirty');
      hintVaultWrite(ctx, 'Notes/n0.md');
      hintVaultWrite(ctx, 'Notes/n1.md');
      hintVaultWrite(ctx, 'Notes/n2.md');
      await vi.advanceTimersByTimeAsync(HINT_DELAY_MS + 10);
      await vi.waitFor(() => expect(peek).toHaveBeenCalledTimes(1));
      expect(index.peekDirty()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failing hint never throws; no drift alert on busy', async () => {
    const bad = { memory: { get index(): never { throw new Error('nope'); } } } as unknown as ServerContext;
    expect(() => hintVaultWrite(bad, 'a.md')).not.toThrow();
    const f = async () => new Response('', { status: 200 });
    const rep = { mode: 'full', dryRun: false, vault: 0, documents: 0, added: 0, replaced: 0, moved: 0, removed: 0, unchanged: 0, skipped: 0, failed: 3, stale: 0, stopped: 'busy' } as const;
    expect(await sendDriftAlert({ config: { NTFY_URL: 'http://n/t' } } as unknown as ServerContext, rep, f)).toBe(false);
  });
});

describe('relations: similar notes', () => {
  const files = () =>
    new Map([
      ['A/boiler.md', note('# Boiler\nchaudière fuite eau panne chauffage')],
      ['A/leak.md', note('# Leak\nchaudière fuite eau panne réparation')],
      ['A/linked.md', note('# Linked\nchaudière fuite eau panne devis')],
      ['A/far.md', note('# Far\nrecette tarte pommes sucre farine')],
      ['_Private/secret.md', note('# S\nchaudière fuite eau panne secret')],
    ]);
  const withLink = (f: Map<string, string>) =>
    f.set('A/boiler.md', note('# Boiler\nchaudière fuite eau panne chauffage [[linked]]'));

  it('adds nearest notes labelled similar, without duplicates, private or self', async () => {
    const f = files();
    withLink(f);
    f.set('_Private/secret.md', f.get('_Private/secret.md')!);
    const { adapter, index } = setup(f);
    const emb = new FakeEmbedder();
    for (const [p, c] of f) await index.put(doc(p, parseBody(c)), emb); // _Private indexed on purpose: must still be excluded
    const rel = await adapter.relations('A/boiler.md', 20);
    const by = new Map(rel.map((h) => [h.uri, h]));
    expect(by.get('A/linked.md')?.meta?.relation).toEqual(['outbound-link']); // not duplicated as similar
    expect(rel.filter((h) => h.uri === 'A/linked.md')).toHaveLength(1);
    expect(by.get('A/leak.md')?.meta?.relation).toEqual(['similar']);
    expect(by.get('A/leak.md')?.excerpt).toBe('similar (suggestion)');
    expect(by.has('_Private/secret.md')).toBe(false);
    expect(by.has('A/boiler.md')).toBe(false);
  });

  it('drops a similar note that vanished from the vault', async () => {
    const f = files();
    const { adapter, index } = setup(f);
    const emb = new FakeEmbedder();
    for (const [p, c] of f) await index.put(doc(p, parseBody(c)), emb);
    f.delete('A/leak.md');
    const uris = (await adapter.relations('A/boiler.md', 20)).map((h) => h.uri);
    expect(uris).not.toContain('A/leak.md');
  });

  it('without an index (or an empty one) relations are link-based only', async () => {
    const f = files();
    withLink(f);
    const plain = new ObsidianAdapter({ baseUrl: 'http://x', apiKey: 'k', fetchImpl: vaultFetch(f) });
    const rel = await plain.relations('A/boiler.md', 20);
    expect(rel.map((h) => h.uri)).toEqual(['A/linked.md']);
    const { adapter } = setup(f); // index attached but empty
    expect((await adapter.relations('A/boiler.md', 20)).map((h) => h.uri)).toEqual(['A/linked.md']);
  });

  it('caps suggestions at 5', async () => {
    const f = new Map<string, string>([['A/a.md', note('# A\nchaudière eau')]]);
    for (let i = 0; i < 8; i++) f.set(`B/n${i}.md`, note(`# N\nchaudière eau ${i}`));
    const { adapter, index } = setup(f);
    const emb = new FakeEmbedder();
    for (const [p, c] of f) await index.put(doc(p, parseBody(c)), emb);
    expect((await adapter.relations('A/a.md', 50)).filter((h) => (h.meta?.relation as string[] | undefined)?.[0] === 'similar')).toHaveLength(5);
  });
});
const parseBody = (md: string): string => md.replace(/^---\n[\s\S]*?---\n+/, '');
