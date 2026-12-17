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
import type { Adapter } from '../src/brain/adapters/types.js';
import { clientOf, checkAdapter, statusView, PROBE_TTL_MS } from '../src/brain/status.js';
import { clearServiceEvents, safeDetail, serviceEvents } from '../src/brain/service-log.js';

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

describe('service checks', () => {
  const ok = { ok: true };
  it('caches 60 s, shares one in-flight check, and passes an abort signal', async () => {
    let signal: AbortSignal | undefined;
    const healthcheck = vi.fn(async (sig?: AbortSignal) => {
      signal = sig;
      await new Promise((r) => setTimeout(r, 10));
      return ok;
    });
    const a = { id: 'x', healthcheck };
    await Promise.all([checkAdapter(a, 1000), checkAdapter(a, 1000)]);
    expect(healthcheck).toHaveBeenCalledTimes(1);
    expect(signal).toBeInstanceOf(AbortSignal);
    await checkAdapter(a, 1000 + PROBE_TTL_MS - 1);
    expect(healthcheck).toHaveBeenCalledTimes(1);
    await checkAdapter(a, 1000 + PROBE_TTL_MS);
    expect(healthcheck).toHaveBeenCalledTimes(2);
  });

  it('really aborts: the signal reaches fetch and a hung service reads "délai dépassé"', async () => {
    let seen: AbortSignal | undefined | null;
    const fetchImpl: FetchLike = (_url, init) =>
      new Promise((_res, rej) => {
        seen = init?.signal;
        init?.signal?.addEventListener('abort', () => rej(new Error('aborted https://secret.host/x')));
      });
    const a = new GitHubAdapter({ token: 't', fetchImpl });
    const r = await checkAdapter(a, 0, 20);
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen?.aborted).toBe(true);
    expect(r).toMatchObject({ ok: false, detail: 'délai dépassé' });
  });

  it('shows only HTTP <n>, délai dépassé or injoignable on failure, never a raw error', async () => {
    const net = { id: 'n', healthcheck: async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:443'); } };
    const http = { id: 'h', healthcheck: async () => ({ ok: false, detail: 'HTTP 502' }) };
    const raw = { id: 'r', healthcheck: async () => ({ ok: false, detail: 'getaddrinfo ENOTFOUND nas.lan' }) };
    expect(await checkAdapter(net, 0)).toMatchObject({ ok: false, detail: 'injoignable' });
    expect(await checkAdapter(http, 0)).toMatchObject({ ok: false, detail: 'HTTP 502' });
    expect(await checkAdapter(raw, 0)).toMatchObject({ ok: false, detail: 'injoignable' });
  });

  const spyFetch = (body: unknown = {}, status = 200) => {
    const calls: Array<{ url: string; signal?: AbortSignal | null }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, signal: init?.signal });
      return new Response(JSON.stringify(body), { status });
    };
    return { fetchImpl, calls };
  };
  const makers: Array<[string, (f: FetchLike) => Adapter, unknown, string]> = [
    ['paperless', (f) => new PaperlessAdapter({ baseUrl: 'http://p', token: 't', fetchImpl: f }), {}, '/api/tags/?page_size=1'],
    ['immich', (f) => new ImmichAdapter({ baseUrl: 'http://i', apiKey: 'k', fetchImpl: f }), {}, '/search/metadata'],
    ['runner', (f) => new RunnerAdapter({ baseUrl: 'http://r', fetchImpl: f }), {}, 'http://r/portfolio.json'],
    ['obsidian', (f) => new ObsidianAdapter({ baseUrl: 'http://o', apiKey: 'k', fetchImpl: f, now: () => NOW }), { authenticated: true }, 'http://o/'],
  ];
  it.each(makers)('%s checks one authenticated endpoint, passes the signal, and reports a 401 as down', async (_n, make, body, expected) => {
    const good = spyFetch(body);
    const sig = AbortSignal.timeout(1000);
    expect(await make(good.fetchImpl).healthcheck(sig)).toEqual({ ok: true });
    expect(good.calls).toHaveLength(1);
    expect(good.calls[0]!.url).toContain(expected);
    expect(good.calls[0]!.signal).toBe(sig);
    if (_n !== 'runner') {
      expect(await make(spyFetch({}, 401).fetchImpl).healthcheck()).toEqual({ ok: false, detail: 'HTTP 401' });
    }
  });

  it('obsidian: an answering but unauthenticated Local REST API is down', async () => {
    const f = spyFetch({ authenticated: false });
    expect(await new ObsidianAdapter({ baseUrl: 'http://o', apiKey: 'bad', fetchImpl: f.fetchImpl, now: () => NOW }).healthcheck()).toEqual({
      ok: false,
      detail: 'clé refusée',
    });
  });

  it('github reads /rate_limit and reports the quota left; a failure reports down', async () => {
    const good = spyFetch({ resources: { core: { remaining: 4870, limit: 5000 } } });
    expect(await new GitHubAdapter({ token: 't', fetchImpl: good.fetchImpl }).healthcheck()).toEqual({
      ok: true,
      detail: 'API 4870/5000 restantes',
    });
    expect(good.calls[0]!.url).toMatch(/\/rate_limit$/);
    expect(await new GitHubAdapter({ token: 't', fetchImpl: spyFetch({}, 401).fetchImpl }).healthcheck()).toEqual({ ok: false, detail: 'HTTP 401' });
  });

  it('journals probe changes (not a healthy first check) and keeps details safe', async () => {
    clearServiceEvents();
    let ok = false;
    const a = { id: 'j', healthcheck: async () => (ok ? { ok: true } : { ok: false, detail: 'HTTP 403' }) };
    const fine = { id: 'k', healthcheck: async () => ({ ok: true }) };
    await checkAdapter(fine, 0);
    await checkAdapter(a, 0);
    await checkAdapter(a, PROBE_TTL_MS); // still failing: nothing new
    ok = true;
    await checkAdapter(a, 2 * PROBE_TTL_MS);
    expect(serviceEvents('k')).toEqual([]);
    expect(serviceEvents('j').map((e) => [e.kind, e.ok, e.detail])).toEqual([['probe', true, 'rétabli'], ['probe', false, 'HTTP 403']]);
    expect(safeDetail('Immich search failed (403)')).toBe('HTTP 403');
    expect(safeDetail('Obsidian read failed (404) for Notes/secret.md')).toBe('HTTP 404');
    expect(safeDetail('getaddrinfo ENOTFOUND nas.lan')).toBe('erreur');
  });

  it('statusView lists every adapter with its check', async () => {
    const registry = new AdapterRegistry();
    registry.register({ id: 'plain', healthcheck: async () => ({ ok: true }) });
    const v = await statusView(ctxWith(registry), { version: '1', startedAt: NOW });
    expect(v.services).toEqual([{ id: 'plain', external: true, capabilities: [], probe: { ok: true, ms: expect.any(Number), at: NOW }, events: [] }]);
  });
});

describe('stats prune is once a day per database', () => {
  it('a second (scoped) view on the same db does not prune again', () => {
    const s = ctxWith().store;
    s.recordToolCall('2026-06-13', 't', 'c', 1, false);
    const view = s.scoped(['x']);
    view.recordToolCall('2026-05-01', 'old', 'c', 1, false); // day <= last prune: no prune run, row stays
    expect(s.toolStats('2026-01-01')).toHaveLength(2);
  });
});
