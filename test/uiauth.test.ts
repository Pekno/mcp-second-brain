import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { startHttpServer } from '../src/http.js';
import { loadConfig } from '../src/config.js';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { TopicStore } from '../src/taxonomy/store.js';
import type { ServerContext } from '../src/context.js';
import { startOidcMock, type OidcMock } from './oidc-mock.js';

const NOW = '2026-06-13T00:00:00.000Z';
const UI_CLIENT = 'brain-ui';

describe('/ui OIDC sign-in (uiauth)', () => {
  let server: Server;
  let base: string;
  let oidc: OidcMock;
  let store: TopicStore;

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await oidc.close();
  });

  async function start(extra: Record<string, string> = {}): Promise<void> {
    oidc = await startOidcMock();
    const registry = new AdapterRegistry();
    store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({
      DATA_DIR: './data',
      MCP_TRANSPORT: 'http',
      OAUTH_ISSUER: oidc.issuer,
      OAUTH_RESOURCE: oidc.resource,
      ...extra,
    } as NodeJS.ProcessEnv);
    const ctx: ServerContext = {
      config: { ...config, MCP_HTTP_PORT: 0 },
      registry,
      store,
      now: () => NOW,
    };
    server = await startHttpServer(ctx);
    const { port } = (server.address() as AddressInfo);
    base = `http://127.0.0.1:${port}`;
  }

  function seed(): void {
    store.createTopic({ slug: 'work', label: 'Work' }, NOW);
    store.createTopic({ slug: 'work/proj', label: 'Proj' }, NOW);
    store.createTopic({ slug: 'personal', label: 'Personal' }, NOW);
  }

  /** Drive the full browser flow: /ui redirect → IdP authorize → /ui/callback → session cookie. */
  async function login(search = ''): Promise<string> {
    const shell = await fetch(`${base}/ui${search}`, { redirect: 'manual' });
    expect(shell.status).toBe(302);
    const flowCookie = shell.headers.getSetCookie()[0]!.split(';')[0]!;
    const authorize = await fetch(shell.headers.get('location')!, { redirect: 'manual' });
    expect(authorize.status).toBe(302);
    // The IdP redirects to the configured callback (the public OAUTH_RESOURCE origin);
    // point it at the test listener instead.
    const cb = authorize.headers.get('location')!.replace(new URL(oidc.resource).origin, base);
    const callback = await fetch(cb, { redirect: 'manual', headers: { cookie: flowCookie } });
    expect(callback.status).toBe(302);
    const session = callback.headers.getSetCookie().find((c) => c.startsWith('ui_session='));
    expect(session).toBeDefined();
    return session!.split(';')[0]!;
  }

  it('redirects an anonymous /ui visit to the IdP as the first client-id audience (PKCE)', async () => {
    // A URL-shaped audience entry can't start an authorize flow — the first client id is picked.
    await start({ OAUTH_AUDIENCE: `https://brain.example.com/mcp, ${UI_CLIENT}` });
    const res = await fetch(`${base}/ui`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('location')!);
    expect(target.origin).toBe(oidc.issuer);
    expect(target.searchParams.get('client_id')).toBe(UI_CLIENT);
    expect(target.searchParams.get('code_challenge_method')).toBe('S256');
    expect(res.headers.getSetCookie()[0]).toContain('ui_oidc=');
    expect(res.headers.getSetCookie()[0]).toContain('HttpOnly');
  });

  it('completes the code exchange and serves the shell + data with the session', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT });
    seed();
    const session = await login();
    const shell = await fetch(`${base}/ui`, { headers: { cookie: session } });
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain('taxonomy graph');
    const api = await fetch(`${base}/ui/api/graph`, { headers: { cookie: session } });
    expect(api.status).toBe(200);
  });

  it('restores the query string (e.g. ?scope=) after the login round-trip', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT });
    const shell = await fetch(`${base}/ui?scope=work`, { redirect: 'manual' });
    const flowCookie = shell.headers.getSetCookie()[0]!.split(';')[0]!;
    const authorize = await fetch(shell.headers.get('location')!, { redirect: 'manual' });
    const cb = authorize.headers.get('location')!.replace(new URL(oidc.resource).origin, base);
    const callback = await fetch(cb, { redirect: 'manual', headers: { cookie: flowCookie } });
    expect(callback.headers.get('location')).toBe('/ui?scope=work');
  });

  it('seals the audience-mapped topic scope into the session (provider-driven view)', async () => {
    await start({
      OAUTH_AUDIENCE: UI_CLIENT,
      TOPIC_SCOPE_BY_AUDIENCE: JSON.stringify({ [UI_CLIENT]: 'work' }),
    });
    seed();
    const session = await login();
    const res = await fetch(`${base}/ui/api/graph`, { headers: { cookie: session } });
    const graph = (await res.json()) as { nodes: Array<{ id: string }> };
    const ids = graph.nodes.map((n) => n.id);
    expect(ids).toContain('topic:work');
    expect(ids).toContain('topic:work/proj');
    expect(ids).not.toContain('topic:personal');
  });

  it('?scope= can only narrow the sealed scope, never widen it', async () => {
    await start({
      OAUTH_AUDIENCE: UI_CLIENT,
      TOPIC_SCOPE_BY_AUDIENCE: JSON.stringify({ [UI_CLIENT]: 'work' }),
    });
    seed();
    const session = await login();
    // Narrowing to a sub-topic works…
    const narrowed = await fetch(`${base}/ui/api/graph?scope=work/proj`, { headers: { cookie: session } });
    const sub = (await narrowed.json()) as { nodes: Array<{ id: string }> };
    expect(sub.nodes.map((n) => n.id)).toContain('topic:work/proj');
    expect(sub.nodes.map((n) => n.id)).not.toContain('topic:work');
    // …but asking for an out-of-scope root yields an empty view, never full access.
    const widened = await fetch(`${base}/ui/api/graph?scope=personal`, { headers: { cookie: session } });
    const out = (await widened.json()) as { nodes: Array<{ id: string }> };
    expect(out.nodes.filter((n) => n.id.startsWith('topic:'))).toEqual([]);
  });

  it('?client= signs in as another configured audience client, sealing ITS mapped scope', async () => {
    await start({
      OAUTH_AUDIENCE: `${UI_CLIENT}, work-ui`,
      TOPIC_SCOPE_BY_AUDIENCE: JSON.stringify({ 'work-ui': 'work' }),
    });
    seed();
    // Default (first) client: no audience mapping → unscoped view.
    const personal = await login();
    const full = await fetch(`${base}/ui/api/graph`, { headers: { cookie: personal } });
    const fullIds = ((await full.json()) as { nodes: Array<{ id: string }> }).nodes.map((n) => n.id);
    expect(fullIds).toContain('topic:personal');
    // ?client=work-ui: the session runs as the scoped client → only its mapped topics exist.
    const work = await login('?client=work-ui');
    const scoped = await fetch(`${base}/ui/api/graph`, { headers: { cookie: work } });
    const workIds = ((await scoped.json()) as { nodes: Array<{ id: string }> }).nodes.map((n) => n.id);
    expect(workIds).toContain('topic:work');
    expect(workIds).not.toContain('topic:personal');
    // An unknown ?client= falls back to the default client, never an arbitrary one.
    const fallback = await fetch(`${base}/ui?client=not-configured`, { redirect: 'manual' });
    const target = new URL(fallback.headers.get('location')!);
    expect(target.searchParams.get('client_id')).toBe(UI_CLIENT);
  });

  it('rejects a tampered session cookie (redirects the shell, 401s the api)', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT });
    const session = await login();
    const forged = session.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    const shell = await fetch(`${base}/ui`, { redirect: 'manual', headers: { cookie: forged } });
    expect(shell.status).toBe(302);
    const api = await fetch(`${base}/ui/api/graph`, { headers: { cookie: forged } });
    expect(api.status).toBe(401);
  });

  it('rejects a callback whose state does not match the flow cookie', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT });
    const shell = await fetch(`${base}/ui`, { redirect: 'manual' });
    const flowCookie = shell.headers.getSetCookie()[0]!.split(';')[0]!;
    const authorize = await fetch(shell.headers.get('location')!, { redirect: 'manual' });
    const cb = new URL(authorize.headers.get('location')!.replace(new URL(oidc.resource).origin, base));
    cb.searchParams.set('state', 'forged-state');
    const res = await fetch(cb, { redirect: 'manual', headers: { cookie: flowCookie } });
    expect(res.status).toBe(403);
  });

  it('without a client-id audience (RFC 8707 default) the dashboard is bearer-only', async () => {
    await start(); // OAUTH_AUDIENCE unset → aud = OAUTH_RESOURCE (a URL) → no browser flow
    const shell = await fetch(`${base}/ui`, { redirect: 'manual' });
    expect(shell.status).toBe(403);
    const api = await fetch(`${base}/ui/api/graph`);
    expect(api.status).toBe(401);
    const withToken = await fetch(`${base}/ui/api/graph`, {
      headers: { Authorization: `Bearer ${await oidc.mint()}` },
    });
    expect(withToken.status).toBe(200);
  });
});
