import { describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { PaperlessAdapter } from '../src/brain/adapters/paperless.js';
import { GitHubAdapter } from '../src/brain/adapters/github.js';
import { ImmichAdapter } from '../src/brain/adapters/immich.js';
import { RunnerAdapter } from '../src/brain/adapters/runner.js';
import { ObsidianAdapter, type FetchLike } from '../src/brain/adapters/obsidian.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { scopeContext, type ServerContext } from '../src/brain/context.js';
import { createServer } from '../src/mcp/server.js';
import { loadConfig } from '../src/brain/config.js';
import { clientOf, probeAdapter, statusView, PROBE_TTL_MS } from '../src/brain/status.js';

const NOW = '2026-06-13T10:00:00.000Z';
const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);

function ctxWith(registry = new AdapterRegistry(), now = NOW): ServerContext {
  return { config, registry, store: new TopicStore(':memory:', registry), now: () => now };
}

describe('tool stats store', () => {
  it('upserts per (day, tool, client) and prunes rows older than 30 days', () => {
    const s = ctxWith().store;
    s.recordToolCall('2026-05-01', 'old', 'c', 5, false);
    s.recordToolCall('2026-06-13', 'search_knowledge', 'web', 100, false);
    s.recordToolCall('2026-06-13', 'search_knowledge', 'web', 300, true);
    expect(s.toolStats('2026-01-01')).toEqual([
      { day: '2026-06-13', tool: 'search_knowledge', client: 'web', calls: 2, errors: 1, msTotal: 400, msMax: 300 },
    ]); // the May row went on the first write of a later day
  });

  it('statusView aggregates per tool, client and a zero-filled 30-day series', async () => {
    const ctx = ctxWith();
    ctx.store.recordToolCall('2026-06-12', 'a', 'x', 10, false);
    ctx.store.recordToolCall('2026-06-13', 'a', 'y', 30, true);
    ctx.store.recordToolCall('2026-06-13', 'b', 'y', 5, false);
    const v = await statusView(ctx, { version: '1', startedAt: '2026-06-13T09:00:00.000Z' });
    expect(v.brain.uptimeSec).toBe(3600);
    expect(v.tools.byTool[0]).toEqual({ tool: 'a', calls: 2, errors: 1, avgMs: 20, maxMs: 30 });
    expect(v.tools.byClient).toEqual([{ client: 'y', calls: 2, errors: 1 }, { client: 'x', calls: 1, errors: 0 }]);
    expect(v.tools.daily).toHaveLength(30);
    expect(v.tools.daily.at(-1)).toEqual({ day: '2026-06-13', calls: 2, errors: 1 });
    expect(v.tools.daily[0]).toEqual({ day: '2026-05-15', calls: 0, errors: 0 });
    expect(v.memory).toEqual({ enabled: false });
  });
});

describe('recording on a tool call', () => {
  async function call(ctx: ServerContext): Promise<void> {
    const server = createServer(ctx);
    const client = new Client({ name: 't', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    await client.callTool({ name: 'list_topics', arguments: {} });
    await client.close();
  }

  it('lands in the real DB, also under a scoped connection, keyed by client id only', async () => {
    const ctx = { ...ctxWith(), caller: 'someone-sub@brain-ui' };
    ctx.store.createTopic({ slug: 'work', label: 'Work' }, NOW);
    await call(scopeContext(ctx, ['work']));
    const rows = ctx.store.toolStats('2026-06-13');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: 'list_topics', client: 'brain-ui', calls: 1, errors: 0 });
    expect(JSON.stringify(rows)).not.toContain('someone-sub');
  });

  it('a failing stats write does not fail the tool call', async () => {
    const ctx = ctxWith();
    vi.spyOn(ctx.store, 'recordToolCall').mockImplementation(() => {
      throw new Error('disk full');
    });
    await expect(call(ctx)).resolves.toBeUndefined();
  });

  it('clientOf keeps only the client id', () => {
    expect(clientOf({ config, caller: 'u@app' })).toBe('app');
    expect(clientOf({ config, caller: 'ui-session' })).toBe('ui-session');
    expect(clientOf({ config })).toBe('stdio');
    expect(clientOf({ config: { ...config, MCP_TRANSPORT: 'http' } })).toBe('unknown');
  });
});

describe('probes', () => {
  it('caches a result for 60 s and times out a hung probe', async () => {
    const probe = vi.fn(async () => ({ ok: true }));
    const a = { id: 'x', healthcheck: async () => ({ ok: true }), probe };
    await probeAdapter(a, 1000);
    await probeAdapter(a, 1000 + PROBE_TTL_MS - 1);
    expect(probe).toHaveBeenCalledTimes(1);
    await probeAdapter(a, 1000 + PROBE_TTL_MS);
    expect(probe).toHaveBeenCalledTimes(2);

    vi.useFakeTimers();
    const hung = { id: 'h', healthcheck: async () => ({ ok: true }), probe: () => new Promise<never>(() => {}) };
    const p = probeAdapter(hung, 0);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await p).toMatchObject({ ok: false, detail: expect.stringContaining('délai') });
    vi.useRealTimers();
  });

  it('statusView marks adapters without the capability as unverified (null probe)', async () => {
    const registry = new AdapterRegistry();
    registry.register({ id: 'plain', healthcheck: async () => ({ ok: true }) });
    const v = await statusView(ctxWith(registry), { version: '1', startedAt: NOW });
    expect(v.services).toEqual([{ id: 'plain', external: true, capabilities: [], probe: null }]);
  });

  const spyFetch = (body: unknown = {}, status = 200) => {
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      urls.push(url);
      return new Response(JSON.stringify(body), { status });
    };
    return { fetchImpl, urls };
  };

  it.each([
    ['paperless', (f: FetchLike) => new PaperlessAdapter({ baseUrl: 'http://p', token: 't', fetchImpl: f }), 'http://p/api/'],
    ['immich', (f: FetchLike) => new ImmichAdapter({ baseUrl: 'http://i', apiKey: 'k', fetchImpl: f }), '/server/ping'],
    ['runner', (f: FetchLike) => new RunnerAdapter({ baseUrl: 'http://r', fetchImpl: f }), 'http://r/status.json'],
    ['obsidian', (f: FetchLike) => new ObsidianAdapter({ baseUrl: 'http://o', apiKey: 'k', fetchImpl: f, now: () => NOW }), 'http://o/'],
  ])('%s probes one cheap read-only endpoint', async (_n, make, expected) => {
    const { fetchImpl, urls } = spyFetch();
    expect(await make(fetchImpl).probe()).toEqual({ ok: true });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain(expected);
  });

  it('github reads /rate_limit and reports the quota left; a failure reports down', async () => {
    const ok = spyFetch({ resources: { core: { remaining: 4870, limit: 5000 } } });
    expect(await new GitHubAdapter({ token: 't', fetchImpl: ok.fetchImpl }).probe()).toEqual({
      ok: true,
      detail: 'API 4870/5000 restantes',
    });
    expect(ok.urls[0]).toMatch(/\/rate_limit$/);
    const bad = spyFetch({}, 401);
    expect(await new GitHubAdapter({ token: 't', fetchImpl: bad.fetchImpl }).probe()).toEqual({ ok: false, detail: 'HTTP 401' });
  });
});
