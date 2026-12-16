import { describe, it, expect } from 'vitest';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { tagResourceTool } from '../src/mcp/tools/resources.js';
import type { ServerContext } from '../src/brain/context.js';
import type { Taggable } from '../src/brain/adapters/types.js';
import { loadConfig } from '../src/brain/config.js';

/** Minimal tag-write adapter that records what it was asked to do. */
class FakeTagger implements Taggable {
  ensured: string[] = [];
  tagged: { ref: string; tags: string[] }[] = [];
  constructor(
    readonly id: string,
    readonly external: boolean,
  ) {}
  async healthcheck() {
    return { ok: true };
  }
  async ensureTag(name: string) {
    this.ensured.push(name);
  }
  async tagResource(ref: string, tags: string[]) {
    this.tagged.push({ ref, tags });
  }
}

function ctxWith(adapters: FakeTagger[]): { ctx: ServerContext; store: TopicStore } {
  const registry = new AdapterRegistry();
  for (const a of adapters) registry.register(a);
  const store = new TopicStore(':memory:', registry);
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  return { ctx: { config, registry, store, now: () => '2026-06-13T00:00:00.000Z' }, store };
}

describe('tag_resource', () => {
  it('tags a vault note with the topic tags by default (path normalized)', async () => {
    const obs = new FakeTagger('obsidian', false);
    const { ctx, store } = ctxWith([obs]);
    store.createTopic({ slug: 'house', label: 'House', tags: ['house'] }, 'now');

    const res = await tagResourceTool(ctx).handler({ topic: 'house', source: 'obsidian', ref: '/House/n.md' });

    expect(res.isError).toBeFalsy();
    expect(obs.tagged).toEqual([{ ref: 'House/n.md', tags: ['house'] }]); // leading slash stripped by guard
  });

  it('blocks tagging an external source for a high-sensitivity topic', async () => {
    const obs = new FakeTagger('obsidian', false);
    const paper = new FakeTagger('paperless', true);
    const { ctx, store } = ctxWith([obs, paper]);
    store.createTopic({ slug: 'health', label: 'Health', sensitivity: 'high', tags: ['health'] }, 'now');

    const res = await tagResourceTool(ctx).handler({ topic: 'health', source: 'paperless', ref: '42' });

    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('sensitivity_blocked');
    expect(paper.tagged).toEqual([]); // never reached the adapter
  });

  it('tags an external document for a normal topic (ref passed opaque, not path-normalized)', async () => {
    const paper = new FakeTagger('paperless', true);
    const { ctx, store } = ctxWith([paper]);
    store.createTopic({ slug: 'finance', label: 'Finance', tags: ['finance'] }, 'now');

    const res = await tagResourceTool(ctx).handler({
      topic: 'finance',
      source: 'paperless',
      ref: '7',
      tags: ['finance', 'invoice'],
    });

    expect(res.isError).toBeFalsy();
    expect(paper.tagged).toEqual([{ ref: '7', tags: ['finance', 'invoice'] }]);
  });

  it('rejects a _Private/ vault ref via the path guard', async () => {
    const obs = new FakeTagger('obsidian', false);
    const { ctx, store } = ctxWith([obs]);
    store.createTopic({ slug: 'house', label: 'House', tags: ['house'] }, 'now');

    const res = await tagResourceTool(ctx).handler({ topic: 'house', source: 'obsidian', ref: '_Private/x.md' });

    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('private_blocked');
    expect(obs.tagged).toEqual([]);
  });
});
