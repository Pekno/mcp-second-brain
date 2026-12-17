import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { scopeContext, type ServerContext } from '../src/brain/context.js';
import { searchKnowledge } from '../src/brain/routing/engine.js';
import { readNote, updateNote, moveNote, relatedResources } from '../src/brain/core.js';
import { ObsidianAdapter, type FetchLike } from '../src/brain/adapters/obsidian.js';
import { MemoryIndex } from '../src/brain/memory/index.js';
import { chunkNote } from '../src/brain/memory/chunk.js';
import { loadConfig } from '../src/brain/config.js';
import { FakeVault } from './fake-vault.js';
import type { KnowledgeHit, Searchable, SearchOptions, Relatable } from '../src/brain/adapters/types.js';

const NOW = '2026-06-13T00:00:00.000Z';
const fm = (lines: string[], body = 'body') => `---\n${lines.join('\n')}\n---\n\n${body}`;

describe('vault search: domain match', () => {
  const notes: Record<string, string> = {
    'Cuisine/own.md': 'plain',
    'Veille/reel.md': fm(['domain:', '  - bookmarks', '  - cuisine']),
    'Veille/solo.md': fm(['domain: cuisine']), // string form
    'Veille/trashed.md': fm(['domain:', '  - cuisine', 'trashed_at: 2026-01-01']),
    'Veille/other.md': fm(['domain:', '  - bookmarks', '  - sport']),
    'Finance/secret.md': fm(['domain:', '  - cuisine']),
  };
  const adapter = new ObsidianAdapter({
    baseUrl: 'http://x',
    apiKey: 'k',
    fetchImpl: (async (url: string) => {
      if (url.includes('/search/simple/')) {
        return new Response(JSON.stringify(Object.keys(notes).map((filename) => ({ filename, matches: [] }))), { status: 200 });
      }
      const p = decodeURIComponent(url.split('/vault/')[1] ?? '');
      return new Response(notes[p] ?? 'nf', { status: notes[p] ? 200 : 404 });
    }) as FetchLike,
  });
  const uris = async (opts?: Parameters<ObsidianAdapter['search']>[3]) =>
    (await adapter.search('q', { folder: 'Cuisine' }, 20, opts)).map((h) => h.uri).sort();

  it('without a topic only the route matches', async () => {
    expect(await uris()).toEqual(['Cuisine/own.md']);
  });
  it('a note domained to the topic matches; trashed, other-topic and excluded folders do not', async () => {
    expect(await uris({ topic: 'cuisine', excludeFolders: ['Finance'] })).toEqual([
      'Cuisine/own.md',
      'Veille/reel.md',
      'Veille/solo.md',
    ]);
  });
});

describe('searchKnowledge hands the topic and the high-topic folders to the vault', () => {
  it('excludes high folders except for the searched lineage', async () => {
    const seen: { topic?: string; ex?: string[] }[] = [];
    const vault: Searchable = {
      id: 'obsidian',
      external: false,
      routeSchema: z.record(z.unknown()),
      async healthcheck() {
        return { ok: true };
      },
      async search(_q: string, _r: unknown, _l: number, o?: SearchOptions): Promise<KnowledgeHit[]> {
        seen.push({ topic: o?.topic, ex: o?.excludeFolders });
        return [];
      },
    };
    const registry = new AdapterRegistry();
    registry.register(vault);
    const store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
    const ctx: ServerContext = { config, registry, store, now: () => NOW };
    store.createTopic({ slug: 'cuisine', label: 'C', sources: { obsidian: { folder: 'Cuisine' } } }, NOW);
    store.createTopic({ slug: 'finance', label: 'F', sensitivity: 'high', sources: { obsidian: { folder: 'Finance' } } }, NOW);
    store.createTopic({ slug: 'finance/inv', label: 'I', sources: { obsidian: { folder: 'Finance/Inv' } } }, NOW);

    await searchKnowledge(ctx, 'q', 'cuisine', 5);
    expect(seen.pop()).toEqual({ topic: 'cuisine', ex: ['Finance', 'Finance/Inv'] });
    await searchKnowledge(ctx, 'q', 'finance/inv', 5);
    expect(seen.pop()).toEqual({ topic: 'finance/inv', ex: [] }); // own lineage may see its folders
  });
});

describe('MemoryIndex domain filter', () => {
  it('matches folder OR tag OR domain', async () => {
    const idx = new MemoryIndex(':memory:');
    const d = (path: string, domain: string[]) => ({ path, hash: path, tags: [], domain, chunks: chunkNote('boiler text'), syncedAt: NOW });
    await idx.put(d('Veille/a.md', ['bookmarks', 'cuisine']));
    await idx.put(d('Veille/b.md', ['bookmarks']));
    await idx.put({ ...d('Cuisine/c.md', []), domain: undefined });
    const paths = (f: object) => idx.searchKeyword('boiler', f, 10).map((h) => h.path).sort();
    expect(paths({ domain: 'cuisine' })).toEqual(['Veille/a.md']);
    expect(paths({ folder: 'Cuisine', domain: 'cuisine' })).toEqual(['Cuisine/c.md', 'Veille/a.md']);
  });
});

describe('scoped connection: read access to domain-linked notes', () => {
  class Vault extends FakeVault {
    async relations(): Promise<KnowledgeHit[]> {
      return [...this.notes.keys()].map((p) => ({ source: 'obsidian', title: p, excerpt: 'x', uri: p }));
    }
  }
  function build() {
    const vault = new Vault(
      new Map([
        ['Cuisine/own.md', 'own'],
        ['Veille/reel.md', fm(['domain:', '  - bookmarks', '  - cuisine'])],
        ['Veille/sport.md', fm(['domain:', '  - bookmarks', '  - sport'])],
        ['Veille/trashed.md', fm(['domain:', '  - cuisine', 'trashed_at: 2026-01-01'])],
        ['Veille/bad.md', fm(['domain: [unclosed'])],
        ['Finance/note.md', fm(['domain:', '  - cuisine'])],
        ['_Private/p.md', fm(['domain:', '  - cuisine'])],
      ]),
    );
    const registry = new AdapterRegistry();
    registry.register(vault as unknown as Relatable & Searchable);
    const store = new TopicStore(':memory:', registry);
    for (const [slug, folder, sensitivity] of [
      ['cuisine', 'Cuisine', 'normal'],
      ['sport', 'Sport', 'normal'],
      ['bookmarks', 'Veille', 'normal'],
      ['finance', 'Finance', 'high'],
    ] as const) {
      store.createTopic({ slug, label: slug, sensitivity, sources: { obsidian: { folder } } }, NOW);
    }
    const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
    const ctx = scopeContext({ config, registry, store, now: () => NOW }, ['cuisine']);
    return { ctx, vault };
  }
  const code = async (p: Promise<unknown>) => ((await p.catch((e: { code?: string }) => e)) as { code?: string }).code;

  it('reads a linked reel, but never writes or moves it', async () => {
    const { ctx } = build();
    expect((await readNote(ctx, 'Veille/reel.md')).path).toBe('Veille/reel.md');
    expect(await code(updateNote(ctx, { path: 'Veille/reel.md', body: 'x' }))).toBe('scope_blocked');
    expect(await code(moveNote(ctx, { path: 'Veille/reel.md', new_folder: 'Cuisine', confirm: true } as never))).toBe('scope_blocked');
  });
  it('refuses a reel of another topic, a trashed one, a malformed one, a private one and an out-of-scope high folder', async () => {
    const { ctx } = build();
    for (const p of ['Veille/sport.md', 'Veille/trashed.md', 'Veille/bad.md', 'Finance/note.md', 'Veille/missing.md']) {
      expect(await code(readNote(ctx, p)), p).toBe('scope_blocked');
    }
    expect(await code(readNote(ctx, '_Private/p.md'))).toBeDefined();
  });
  it('get_related surfaces linked notes only', async () => {
    const { ctx } = build();
    const res = await relatedResources(ctx, { source: 'obsidian', ref: 'Cuisine/own.md', limit: 20 } as never);
    expect(res.related.map((r) => r.uri).sort()).toEqual(['Cuisine/own.md', 'Veille/reel.md']);
  });
  it('a malformed scope still yields the empty view', async () => {
    const { ctx } = build();
    const empty = scopeContext(ctx, []);
    expect(empty.store.listTopics()).toEqual([]);
    expect(await code(readNote(empty, 'Veille/reel.md'))).toBe('adapter_unavailable'); // no adapter, no read
  });
});
