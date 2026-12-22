import { describe, it, expect } from 'vitest';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { PaperlessAdapter } from '../src/brain/adapters/paperless.js';
import { ImmichAdapter } from '../src/brain/adapters/immich.js';
import { RunnerAdapter } from '../src/brain/adapters/runner.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { scopeContext, type ServerContext } from '../src/brain/context.js';
import { TOOL_FACTORIES } from '../src/mcp/server.js';

const PORTFOLIO = ['get_portfolio', 'lookup_instrument', 'record_transaction', 'edit_transaction', 'upsert_instrument', 'upsert_account'];
const PAPERLESS = ['search_documents', 'get_document'];
const IMMICH = ['search_photos', 'get_photo'];

const registered = (ctx: ServerContext) =>
  TOOL_FACTORIES.map((f) => f(ctx)).filter((d) => d.available !== false).map((d) => d.name);

function makeCtx(): ServerContext {
  const registry = new AdapterRegistry();
  registry.register(new PaperlessAdapter({ baseUrl: 'http://p', token: 't' }));
  registry.register(new ImmichAdapter({ baseUrl: 'http://i', apiKey: 'k' }));
  registry.register(new RunnerAdapter({ baseUrl: 'http://r' }));
  const store = new TopicStore(':memory:', registry);
  store.createTopic({ slug: 'finance', label: 'Finance', sources: { runner: {}, paperless: { tags: ['f'] } } }, 'now');
  store.createTopic({ slug: 'house', label: 'House', sources: {} }, 'now');
  return { registry, store, now: () => 'now', config: { APP_LANGUAGE: 'fr' } } as unknown as ServerContext;
}

describe('source-specific tools are registered only when their adapter is present', () => {
  it('unscoped context with every adapter exposes all of them', () => {
    expect(registered(makeCtx())).toEqual(expect.arrayContaining([...PORTFOLIO, ...PAPERLESS, ...IMMICH]));
  });

  it('a scope that routes neither runner nor paperless nor immich hides them', () => {
    const names = registered(scopeContext(makeCtx(), ['house']));
    for (const n of [...PORTFOLIO, ...PAPERLESS, ...IMMICH]) expect(names).not.toContain(n);
  });

  it('a scope routing runner and paperless keeps those and still hides immich', () => {
    const names = registered(scopeContext(makeCtx(), ['finance']));
    expect(names).toEqual(expect.arrayContaining([...PORTFOLIO, ...PAPERLESS]));
    for (const n of IMMICH) expect(names).not.toContain(n);
  });

  it('an empty registry hides them too', () => {
    const registry = new AdapterRegistry();
    const store = new TopicStore(':memory:', registry);
    const names = registered({ registry, store, now: () => 'now' } as unknown as ServerContext);
    for (const n of [...PORTFOLIO, ...PAPERLESS, ...IMMICH]) expect(names).not.toContain(n);
  });
});

describe('list_topics and instructions stay compact', () => {
  it('list_topics returns only routing fields, no persona or source routes', async () => {
    const ctx = makeCtx();
    ctx.store.createTopic({ slug: 'finance/pea', label: 'PEA', persona: 'rules', sensitivity: 'high' }, 'now');
    const { listTopics } = await import('../src/mcp/tools/topics.js');
    const res = await listTopics(ctx).handler({});
    const topics = (res.structuredContent as { topics: Record<string, unknown>[] }).topics;
    const fin = topics.find((t) => t.slug === 'finance')!;
    expect(Object.keys(fin).sort()).toEqual(['label', 'routes_when', 'sensitivity', 'slug', 'sources']);
    expect(fin.sources).toEqual(['runner', 'paperless']);
    expect(topics.find((t) => t.slug === 'finance/pea')!.sensitivity).toBe('high');
  });

  it('renderInstructions clips long routes_when at a word boundary', async () => {
    const ctx = makeCtx();
    ctx.store.createTopic({ slug: 'long', label: 'Long', routes_when: 'word '.repeat(60) }, 'now');
    const { renderInstructions } = await import('../src/mcp/server.js');
    const line = renderInstructions(ctx).split('\n').find((l) => l.startsWith('- long'))!;
    expect(line).toContain('word…');
    expect(line.length).toBeLessThan(170);
  });

  it('renderInstructions tells the agent to record lessons', async () => {
    const { renderInstructions } = await import('../src/mcp/server.js');
    expect(renderInstructions(makeCtx())).toContain('save a `lesson` note (extra_frontmatter `kind`: preference|correction|outcome, `evidence`: a link).');
  });

  it('clips a hint with no space or an emoji at the cut without collapsing or splitting a pair', async () => {
    const ctx = makeCtx();
    const { renderInstructions } = await import('../src/mcp/server.js');
    ctx.store.createTopic({ slug: 'nospace', label: 'N', routes_when: 'a'.repeat(121) }, 'now');
    ctx.store.createTopic({ slug: 'emoji', label: 'E', routes_when: 'a'.repeat(119) + '😀'.repeat(5) }, 'now');
    const lines = renderInstructions(ctx).split('\n');
    expect(lines.find((l) => l.startsWith('- nospace'))).toContain(`${'a'.repeat(120)}…`);
    const emoji = lines.find((l) => l.startsWith('- emoji'))!;
    expect(emoji).toContain(`${'a'.repeat(119)}…`);
    expect(emoji).not.toMatch(/[\uD800-\uDBFF]…/);
  });
});
