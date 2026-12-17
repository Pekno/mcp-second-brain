import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { startHttpServer } from '../src/http.js';
import { loadConfig } from '../src/brain/config.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import type { ServerContext } from '../src/brain/context.js';
import { FakeVault } from './fake-vault.js';
import { startOidcMock, type OidcMock } from './oidc-mock.js';

const NOW = '2026-06-13T00:00:00.000Z';

// The brain's /ui/api/* and /ui/media/* are bearer-only; the browser sign-in lives in web/.
describe('/ui/api bearer-only', () => {
  let server: Server;
  let base: string;
  let oidc: OidcMock;
  let store: TopicStore;
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await oidc.close();
  });

  async function start(vault?: FakeVault): Promise<void> {
    oidc = await startOidcMock();
    const registry = new AdapterRegistry();
    if (vault) registry.register(vault as never);
    store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({
      DATA_DIR: './data', MCP_TRANSPORT: 'http', OAUTH_ISSUER: oidc.issuer, OAUTH_RESOURCE: oidc.resource,
    } as NodeJS.ProcessEnv);
    const ctx: ServerContext = { config: { ...config, MCP_HTTP_PORT: 0 }, registry, store, now: () => NOW };
    server = await startHttpServer(ctx);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    store.createTopic({ slug: 'work', label: 'Work' }, NOW);
    store.createTopic({ slug: 'work/proj', label: 'Proj' }, NOW);
    store.createTopic({ slug: 'personal', label: 'Personal' }, NOW);
  }
  const bearer = async (scope: string) => ({ Authorization: `Bearer ${await oidc.mint({ claims: { scope } })}` });
  const ids = async (path: string, headers: Record<string, string>) =>
    ((await (await fetch(`${base}${path}`, { headers })).json()) as { nodes: Array<{ id: string }> }).nodes.map((n) => n.id);

  it('401s without a bearer, ignoring any cookie', async () => {
    await start();
    expect((await fetch(`${base}/ui/api/graph`)).status).toBe(401);
    expect((await fetch(`${base}/ui/api/graph`, { headers: { cookie: 'ui_session=x' } })).status).toBe(401);
    expect((await fetch(`${base}/ui/media/a/b.jpg`)).status).toBe(401);
    expect((await fetch(`${base}/ui/api/graph`, { headers: { Authorization: 'Bearer nope' } })).status).toBe(401);
  });

  it('derives the topic scope from the token and ?scope= only narrows it', async () => {
    await start();
    expect(await ids('/ui/api/graph', await bearer('openid mcp:access'))).toContain('topic:personal');
    const work = await bearer('openid mcp:access:work');
    const scoped = await ids('/ui/api/graph', work);
    expect(scoped).toContain('topic:work/proj');
    expect(scoped).not.toContain('topic:personal');
    expect(await ids('/ui/api/graph?scope=work/proj', work)).not.toContain('topic:work');
    expect((await ids('/ui/api/graph?scope=personal', work)).filter((i) => i.startsWith('topic:'))).toEqual([]);
  });

  it('a token with no mcp:access scope sees an empty view', async () => {
    await start();
    const ids0 = await ids('/ui/api/graph', await bearer('openid'));
    expect(ids0.filter((i) => i.startsWith('topic:'))).toEqual([]);
  });

  it('/ui/api/me reports unscoped and scope (the web container adds `runner`)', async () => {
    await start();
    const get = async (path: string, h: Record<string, string>) => (await fetch(`${base}${path}`, { headers: h })).json();
    expect(await get('/ui/api/me', await bearer('openid mcp:access'))).toEqual({ unscoped: true, scope: null });
    expect(await get('/ui/api/me', await bearer('openid mcp:access:work'))).toEqual({ unscoped: false, scope: ['work'] });
    expect(await get('/ui/api/me?scope=work', await bearer('openid mcp:access'))).toEqual({ unscoped: false, scope: ['work'] });
  });

  it('serves health and status to an unscoped token and 403s a scoped one', async () => {
    await start(new FakeVault(new Map([['work/a.md', '---\ndomain: [work]\n---\n[[gone]]']])));
    const full = await bearer('openid mcp:access');
    const scoped = await bearer('openid mcp:access:work');
    for (const p of ['/ui/api/health', '/ui/api/status']) {
      expect((await fetch(`${base}${p}`, { headers: full })).status, p).toBe(200);
      expect((await fetch(`${base}${p}`, { headers: scoped })).status, p).toBe(403);
      expect((await fetch(`${base}${p}`)).status, p).toBe(401);
    }
  });

  it('no longer serves pages, the sign-in callback, the runner proxy or the classic page', async () => {
    await start();
    const full = await bearer('openid mcp:access');
    for (const p of ['/ui', '/ui/', '/ui/agenda', '/ui/callback', '/ui/runner/', '/ui/classic', '/ui/assets/app.js']) {
      const res = await fetch(`${base}${p}`, { headers: full, redirect: 'manual' });
      expect(res.status, p).toBe(404);
    }
  });
});
