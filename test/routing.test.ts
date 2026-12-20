import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { searchKnowledge, resolveTopics } from '../src/brain/routing/engine.js';
import type { ServerContext } from '../src/brain/context.js';
import type { KnowledgeHit, Searchable } from '../src/brain/adapters/types.js';
import { loadConfig } from '../src/brain/config.js';

class StubSource implements Searchable {
  calls = 0;
  constructor(
    readonly id: string,
    private readonly behavior: 'ok' | 'throw',
    private readonly hit: Partial<KnowledgeHit> = {},
    readonly external = id !== 'obsidian', // mirror production: obsidian is the only local source
  ) {}
  readonly routeSchema = z.record(z.string(), z.unknown());
  async healthcheck() {
    return { ok: true };
  }
  async search(query: string): Promise<KnowledgeHit[]> {
    this.calls++;
    if (this.behavior === 'throw') throw new Error('source down');
    return [
      {
        source: this.id,
        title: `${this.id} hit`,
        excerpt: `match for ${query}`,
        uri: `${this.id}://1`,
        score: this.hit.score ?? 0.5,
        ...this.hit,
      },
    ];
  }
}

function ctxWith(adapters: Searchable[]): { ctx: ServerContext; store: TopicStore } {
  const registry = new AdapterRegistry();
  for (const a of adapters) registry.register(a);
  const store = new TopicStore(':memory:', registry);
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  return { ctx: { config, registry, store, now: () => '2026-06-13T00:00:00.000Z' }, store };
}

describe('resolveTopics', () => {
  it('returns the explicit topic when a slug is given', () => {
    const { ctx, store } = ctxWith([new StubSource('obsidian', 'ok')]);
    store.createTopic({ slug: 'projects', label: 'Projects', routes_when: 'code repos' }, 'now');
    expect(resolveTopics(ctx, 'anything', 'projects').map((t) => t.slug)).toEqual(['projects']);
  });

  it('infers topics by token overlap when no slug given', () => {
    const { ctx, store } = ctxWith([new StubSource('obsidian', 'ok')]);
    store.createTopic({ slug: 'house', label: 'House', routes_when: 'nas homelab network' }, 'now');
    store.createTopic({ slug: 'finance', label: 'Finance', routes_when: 'banking taxes' }, 'now');
    expect(resolveTopics(ctx, 'my homelab nas setup').map((t) => t.slug)).toContain('house');
  });
});

describe('searchKnowledge — stale hits', () => {
  it('sorts hits flagged meta.stale after fresh ones, whatever their score, without dropping them', async () => {
    const stale = new StubSource('obsidian', 'ok', { score: 0.99, meta: { stale: true } });
    const fresh = new StubSource('github', 'ok', { score: 0.1 });
    const { ctx, store } = ctxWith([stale, fresh]);
    store.createTopic(
      { slug: 'projects', label: 'Projects', sources: { obsidian: {}, github: { repos: ['x/y'] } } as never },
      'now',
    );
    const res = await searchKnowledge(ctx, 'q', 'projects', 15);
    expect(res.hits.map((h) => h.source)).toEqual(['github', 'obsidian']);
  });
});

describe('searchKnowledge — fan-out and degradation', () => {
  it('merges hits from all sources of a topic, sorted by score', async () => {
    const obs = new StubSource('obsidian', 'ok', { score: 0.4 });
    const gh = new StubSource('github', 'ok', { score: 0.9 });
    const { ctx, store } = ctxWith([obs, gh]);
    store.createTopic(
      { slug: 'projects', label: 'Projects', sources: { obsidian: {}, github: { repos: ['x/y'] } } as never },
      'now',
    );

    const res = await searchKnowledge(ctx, 'SideApp', 'projects', 15);

    expect(res.hits.map((h) => h.source)).toEqual(['github', 'obsidian']); // 0.9 before 0.4
    expect(res.routed_to).toEqual([{ topic: 'projects', sources: ['obsidian', 'github'] }]);
    expect(res.warnings).toEqual([]);
  });

  it('degrades gracefully when one source throws — call still succeeds', async () => {
    const obs = new StubSource('obsidian', 'ok');
    const paper = new StubSource('paperless', 'throw');
    const { ctx, store } = ctxWith([obs, paper]);
    store.createTopic(
      { slug: 'finance', label: 'Finance', sources: { obsidian: {}, paperless: { tags: ['finance'] } } as never },
      'now',
    );

    const res = await searchKnowledge(ctx, 'invoice', 'finance', 15);

    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]?.source).toBe('obsidian');
    expect(res.routed_to[0]?.sources).toContain('paperless'); // attempt recorded
    expect(res.warnings.join(' ')).toMatch(/paperless.*failed/i);
  });

  it('sensitivity gate blocks external sources for high topics, keeps vault', async () => {
    const obs = new StubSource('obsidian', 'ok');
    const paper = new StubSource('paperless', 'ok');
    const { ctx, store } = ctxWith([obs, paper]);
    store.createTopic(
      {
        slug: 'health',
        label: 'Health',
        sensitivity: 'high',
        sources: { obsidian: {}, paperless: { tags: ['health'] } } as never,
      },
      'now',
    );

    const res = await searchKnowledge(ctx, 'lab results', 'health', 15);

    expect(paper.calls).toBe(0); // external source never queried
    expect(res.hits.every((h) => h.source === 'obsidian')).toBe(true);
    expect(res.routed_to[0]?.sources).toEqual(['obsidian']);
    expect(res.warnings.join(' ')).toMatch(/high-sensitivity/);
  });

  it('rollup: searching a parent sweeps its sub-topics; a child search does not climb up', async () => {
    const obs = new StubSource('obsidian', 'ok');
    const { ctx, store } = ctxWith([obs]);
    store.createTopic({ slug: 'projects', label: 'Projects', sources: { obsidian: {} } as never }, 'now');
    store.createTopic(
      { slug: 'projects/scraper', label: 'Scraper', sources: { obsidian: {} } as never },
      'now',
    );

    const parent = await searchKnowledge(ctx, 'q', 'projects', 15);
    expect(parent.routed_to.map((r) => r.topic)).toEqual(['projects', 'projects/scraper']); // swept down

    const child = await searchKnowledge(ctx, 'q', 'projects/scraper', 15);
    expect(child.routed_to.map((r) => r.topic)).toEqual(['projects/scraper']); // no climb to parent
  });

  it('rollup respects each child gate: a high child swept from a normal parent stays off-box', async () => {
    const obs = new StubSource('obsidian', 'ok');
    const paper = new StubSource('paperless', 'ok');
    const { ctx, store } = ctxWith([obs, paper]);
    store.createTopic({ slug: 'projects', label: 'Projects', sources: { obsidian: {} } as never }, 'now');
    store.createTopic(
      {
        slug: 'projects/secret',
        label: 'Secret',
        sensitivity: 'high',
        sources: { obsidian: {}, paperless: { tags: ['secret'] } } as never,
      },
      'now',
    );

    const res = await searchKnowledge(ctx, 'q', 'projects', 15);

    expect(paper.calls).toBe(0); // high child's external source never queried, even via parent rollup
    const secret = res.routed_to.find((r) => r.topic === 'projects/secret');
    expect(secret?.sources).toEqual(['obsidian']); // only the local source for the high child
  });

  it('sensitivity cascades: a sub-topic of a high parent never reaches an external source', async () => {
    const obs = new StubSource('obsidian', 'ok');
    const paper = new StubSource('paperless', 'ok');
    const { ctx, store } = ctxWith([obs, paper]);
    // Parent is high; child is declared normal — effective sensitivity must still gate the child.
    store.createTopic({ slug: 'family', label: 'Family', sensitivity: 'high' }, 'now');
    store.createTopic(
      {
        slug: 'family/kids',
        label: 'Kids',
        sources: { obsidian: {}, paperless: { tags: ['kids'] } } as never,
      },
      'now',
    );

    const res = await searchKnowledge(ctx, 'school records', 'family/kids', 15);

    expect(paper.calls).toBe(0); // inherited high → external source never queried
    expect(res.routed_to[0]?.sources).toEqual(['obsidian']);
    expect(res.warnings.join(' ')).toMatch(/high-sensitivity/);
  });

  it('layers ancestor personas in-band for a sub-topic', async () => {
    const obs = new StubSource('obsidian', 'ok');
    const { ctx, store } = ctxWith([obs]);
    store.createTopic({ slug: 'dev', label: 'Developer', persona: 'Think like an engineer.' }, 'now');
    store.createTopic(
      { slug: 'dev/scraper', label: 'Scraper', persona: 'Mind rate limits.', sources: { obsidian: {} } } as never,
      'now',
    );
    const res = await searchKnowledge(ctx, 'q', 'dev/scraper', 15);
    expect(res.persona).toContain('Think like an engineer.');
    expect(res.persona).toContain('Mind rate limits.');
  });

  it('no topic match → warns and falls back to local sources only (never off-box)', async () => {
    const obs = new StubSource('obsidian', 'ok');
    const gh = new StubSource('github', 'ok');
    const { ctx, store } = ctxWith([obs, gh]);
    store.createTopic(
      {
        slug: 'house',
        label: 'House',
        routes_when: 'nas homelab',
        sources: { obsidian: {}, github: { repos: ['x/y'] } } as never,
      },
      'now',
    );

    // query shares no tokens with any label/routes_when → resolveTopics returns []
    const res = await searchKnowledge(ctx, 'zzz nonsense quux', undefined, 15);

    expect(obs.calls).toBe(1); // local vault searched as fallback
    expect(gh.calls).toBe(0); // external source NOT queried on an unrouted fallback
    expect(res.warnings.join(' ')).toMatch(/no topic matched/i);
    expect(res.routed_to[0]?.sources).toEqual(['obsidian']);
  });

  it('returns the resolved topic persona in-band', async () => {
    const obs = new StubSource('obsidian', 'ok');
    const { ctx, store } = ctxWith([obs]);
    store.createTopic(
      { slug: 'finance', label: 'Finance', persona: 'Be exact with figures.', sources: { obsidian: {} } } as never,
      'now',
    );
    const res = await searchKnowledge(ctx, 'q', 'finance', 15);
    expect(res.persona).toBe('Be exact with figures.');
  });

  it('redacts secrets in returned excerpts', async () => {
    const leaky = new StubSource('obsidian', 'ok', {
      excerpt: 'token AKIAIOSFODNN7EXAMPLE leaked',
    });
    const { ctx, store } = ctxWith([leaky]);
    store.createTopic({ slug: 'house', label: 'House', sources: { obsidian: {} } as never }, 'now');
    const res = await searchKnowledge(ctx, 'q', 'house', 15);
    expect(res.hits[0]?.excerpt).toContain('[REDACTED:aws_access_key]');
  });
});
