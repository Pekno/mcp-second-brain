import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { buildGraph, topicResources, agendaView, UI_HTML, UI_DENIED_HTML } from '../src/web/ui.js';
import type { ServerContext } from '../src/brain/context.js';
import type {
  Agendable,
  AgendaEntry,
  KnowledgeHit,
  NoteContent,
  NoteRef,
  Readable,
  Searchable,
} from '../src/brain/adapters/types.js';
import { loadConfig } from '../src/brain/config.js';

class StubSource implements Searchable {
  calls = 0;
  constructor(
    readonly id: string,
    private readonly behavior: 'ok' | 'throw' = 'ok',
    private readonly excerpt = 'plain excerpt',
    readonly external = id !== 'obsidian', // mirror production: obsidian is the only local source
  ) {}
  readonly routeSchema = z.record(z.unknown());
  async healthcheck() {
    return { ok: true };
  }
  async search(query: string): Promise<KnowledgeHit[]> {
    this.calls++;
    if (this.behavior === 'throw') throw new Error('source down');
    return [{ source: this.id, title: this.id + ' hit', excerpt: this.excerpt, uri: this.id + '://1' }];
  }
}

function ctxWith(adapters: Searchable[]): { ctx: ServerContext; store: TopicStore } {
  const registry = new AdapterRegistry();
  for (const a of adapters) registry.register(a);
  const store = new TopicStore(':memory:', registry);
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  return { ctx: { config, registry, store, now: () => '2026-06-13T00:00:00.000Z' }, store };
}

describe('buildGraph', () => {
  it('emits topic, adapter and tag nodes plus a topic→tag edge', () => {
    const { ctx, store } = ctxWith([new StubSource('obsidian'), new StubSource('paperless')]);
    store.createTopic(
      {
        slug: 'house',
        label: 'House',
        tags: ['house'],
        sources: { obsidian: {}, paperless: { tags: ['house'] } } as never,
      } as never,
      'now',
    );

    const { nodes, edges } = buildGraph(ctx);
    const ids = nodes.map((n) => n.id);
    expect(ids).toContain('topic:house');
    expect(ids).toContain('adapter:obsidian');
    expect(ids).toContain('adapter:paperless');
    expect(ids).toContain('tag:house');
    expect(edges).toContainEqual(
      expect.objectContaining({ from: 'topic:house', to: 'tag:house', kind: 'tag' }),
    );
    // local vs external flag is carried on the adapter node
    expect(nodes.find((n) => n.id === 'adapter:obsidian')?.external).toBe(false);
    expect(nodes.find((n) => n.id === 'adapter:paperless')?.external).toBe(true);
  });

  it('emits a parent → sub-topic edge for the slug-path hierarchy', () => {
    const { ctx, store } = ctxWith([new StubSource('obsidian')]);
    store.createTopic({ slug: 'projects', label: 'Projects', sources: { obsidian: {} } as never } as never, 'now');
    store.createTopic(
      { slug: 'projects/side-app', label: 'Side App', sources: { obsidian: {} } as never } as never,
      'now',
    );

    const { edges } = buildGraph(ctx);
    expect(edges).toContainEqual(
      expect.objectContaining({
        from: 'topic:projects',
        to: 'topic:projects/side-app',
        kind: 'parent',
      }),
    );
  });

  it('flags a high-sensitivity topic→external edge as gated (invariant #3, made visible)', () => {
    const { ctx, store } = ctxWith([new StubSource('obsidian'), new StubSource('paperless')]);
    store.createTopic(
      {
        slug: 'health',
        label: 'Health',
        sensitivity: 'high',
        sources: { obsidian: {}, paperless: { tags: ['health'] } } as never,
      } as never,
      'now',
    );

    const { edges } = buildGraph(ctx);
    const toPaperless = edges.find((e) => e.from === 'topic:health' && e.to === 'adapter:paperless');
    const toObsidian = edges.find((e) => e.from === 'topic:health' && e.to === 'adapter:obsidian');
    expect(toPaperless?.gated).toBe(true); // external source, high topic → drawn as blocked
    expect(toObsidian?.gated).toBe(false); // local vault stays open
  });
});

// A readable + searchable source (like Obsidian). search() throws so a test can prove the drill-down
// enumerated the folder instead of relevance-searching.
class ReadableSource implements Readable, Searchable {
  readonly external = false;
  readonly routeSchema = z.record(z.unknown());
  constructor(
    readonly id: string,
    private readonly notes: NoteRef[],
  ) {}
  async healthcheck() {
    return { ok: true };
  }
  async listFolder(): Promise<NoteRef[]> {
    return this.notes;
  }
  async readNote(path: string): Promise<NoteContent> {
    return { path, frontmatter: {}, body: '' };
  }
  async walk(): Promise<NoteRef[]> {
    return this.notes;
  }
  async search(): Promise<KnowledgeHit[]> {
    throw new Error('search must not be called when a folder is listable');
  }
}

describe('topicResources — drill-down', () => {
  it('enumerates a readable source by folder (exact count) instead of searching', async () => {
    const notes = [
      { path: 'House/a.md', title: 'a' },
      { path: 'House/b.md', title: 'b' },
    ];
    const { ctx, store } = ctxWith([new ReadableSource('obsidian', notes)]);
    store.createTopic(
      { slug: 'house', label: 'House', sources: { obsidian: { folder: 'House' } } as never } as never,
      'now',
    );

    const res = await topicResources(ctx, 'house');
    if ('error' in res) throw new Error('unexpected error result');
    const obs = res.sources.find((s) => s.adapterId === 'obsidian');
    expect(obs?.count).toBe(2); // real folder size, no relevance query
    expect(obs?.items?.map((i) => i.uri)).toEqual(['House/a.md', 'House/b.md']);
    expect(obs?.warning).toBeUndefined();
  });

  it('redacts secrets in returned excerpts', async () => {
    const leaky = new StubSource('obsidian', 'ok', 'key AKIAIOSFODNN7EXAMPLE leaked');
    const { ctx, store } = ctxWith([leaky]);
    store.createTopic({ slug: 'house', label: 'House', sources: { obsidian: {} } as never } as never, 'now');

    const res = await topicResources(ctx, 'house');
    if ('error' in res) throw new Error('unexpected error result');
    const items = res.sources[0]?.items ?? [];
    expect(items[0]?.excerpt).toContain('[REDACTED:aws_access_key]');
  });

  it('degrades a throwing source to a warning instead of rejecting', async () => {
    const { ctx, store } = ctxWith([new StubSource('obsidian'), new StubSource('paperless', 'throw')]);
    store.createTopic(
      { slug: 'finance', label: 'Finance', sources: { obsidian: {}, paperless: { tags: ['x'] } } as never } as never,
      'now',
    );

    const res = await topicResources(ctx, 'finance');
    if ('error' in res) throw new Error('unexpected error result');
    const paper = res.sources.find((s) => s.adapterId === 'paperless');
    expect(paper?.warning).toMatch(/source down/);
  });

  it('refuses a traversal folder at the drill-down sink (defense in depth, invariant #1)', async () => {
    // A topic whose stored obsidian folder escapes the vault (permissive stub schema lets it be stored)
    // must NOT reach the REST API — topicResources normalizes it and degrades to a warning.
    const { ctx, store } = ctxWith([new ReadableSource('obsidian', [{ path: 'x.md', title: 'x' }])]);
    store.createTopic(
      { slug: 'evil', label: 'Evil', sources: { obsidian: { folder: '../../etc' } } as never } as never,
      'now',
    );

    const res = await topicResources(ctx, 'evil');
    if ('error' in res) throw new Error('unexpected error result');
    const obs = res.sources.find((s) => s.adapterId === 'obsidian');
    expect(obs?.warning).toMatch(/traversal/);
    expect(obs?.items).toBeUndefined(); // never listed the folder
  });

  it('serves the agenda feed with day math, horizon, and redacted text (invariant #2)', async () => {
    class StubAgendable implements Agendable {
      readonly external = false;
      readonly routeSchema = z.record(z.unknown());
      constructor(
        readonly id: string,
        private readonly entries: AgendaEntry[],
      ) {}
      async healthcheck() {
        return { ok: true };
      }
      async agenda(): Promise<AgendaEntry[]> {
        return this.entries;
      }
    }
    const entries: AgendaEntry[] = [
      { title: 'n', text: 'renew key AKIAIOSFODNN7EXAMPLE', kind: 'due', date: '2026-06-14', uri: 'House/a.md', domain: ['house'] },
      { title: 'n', text: 'far away', kind: 'due', date: '2026-12-01', uri: 'House/b.md', domain: ['house'] },
    ];
    const { ctx, store } = ctxWith([new StubAgendable('obsidian', entries) as unknown as Searchable]);
    store.createTopic({ slug: 'house', label: 'House', sources: { obsidian: {} } as never } as never, 'now');

    // Midday UTC so localYMD is timezone-stable (same trick as agenda.test.ts).
    const view = await agendaView({ ...ctx, now: () => '2026-06-13T12:00:00.000Z' });
    expect(view.today).toBe('2026-06-13');
    expect(view.horizonDays).toBe(7);
    expect(view.items).toHaveLength(1); // beyond-horizon item dropped
    expect(view.items[0]?.daysUntil).toBe(1);
    expect(view.items[0]?.text).toContain('[REDACTED:aws_access_key]');
  });

  it('never queries an external source for a high-sensitivity topic', async () => {
    const paper = new StubSource('paperless');
    const { ctx, store } = ctxWith([new StubSource('obsidian'), paper]);
    store.createTopic(
      {
        slug: 'health',
        label: 'Health',
        sensitivity: 'high',
        sources: { obsidian: {}, paperless: { tags: ['health'] } } as never,
      } as never,
      'now',
    );

    const res = await topicResources(ctx, 'health');
    if ('error' in res) throw new Error('unexpected error result');
    expect(paper.calls).toBe(0); // gated: not searched
    expect(res.sources.find((s) => s.adapterId === 'paperless')?.gated).toBe(true);
  });
});

describe('served pages are self-hosted', () => {
  // Anything a browser fetches on page load from another host tells that host the visitor's IP
  // and that the dashboard was opened. Plain <a href> links are fine: they load nothing.
  const OUTSIDE_LOAD =
    /<(?:link|script|img|iframe|source|video|audio)\b[^>]*\b(?:href|src)\s*=\s*["']?(?:https?:)?\/\/|@import|url\(\s*["']?(?:https?:)?\/\//i;

  it('the graph page and the denied page load nothing from an outside address', () => {
    expect(UI_HTML).not.toMatch(OUTSIDE_LOAD);
    expect(UI_DENIED_HTML).not.toMatch(OUTSIDE_LOAD);
  });
});
