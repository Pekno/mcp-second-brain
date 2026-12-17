import { describe, it, expect, afterEach, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import http, { type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHttpServer } from '../src/http.js';
import { loadConfig } from '../src/brain/config.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import type { ServerContext } from '../src/brain/context.js';
import { FakeVault } from './fake-vault.js';
import { startOidcMock, type OidcMock } from './oidc-mock.js';

const NOW = '2026-06-13T00:00:00.000Z';
const UI_CLIENT = 'brain-ui';

// Fixture for the built web app (no real build needed): index.html, one asset, one file outside assets/.
const dist = mkdtempSync(join(tmpdir(), 'brain-web-'));
mkdirSync(join(dist, 'assets'));
writeFileSync(join(dist, 'index.html'), '<!doctype html><title>NEW-APP</title>');
writeFileSync(join(dist, 'assets', 'app-abc.js'), 'console.log(1)');
writeFileSync(join(dist, 'assets', 'notes.txt'), 'nope');
writeFileSync(join(dist, 'secret.js'), 'SECRET');

/** GET with the path sent verbatim (fetch would normalise `..`). */
function raw(base: string, path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(base + path, (r) => {
        let body = '';
        r.on('data', (c: Buffer) => (body += c.toString()));
        r.on('end', () => resolve({ status: r.statusCode!, headers: r.headers, body }));
      })
      .on('error', reject);
  });
}

describe('/ui OIDC sign-in (uiauth)', () => {
  afterAll(() => rmSync(dist, { recursive: true, force: true }));
  let server: Server;
  let base: string;
  let oidc: OidcMock;
  let store: TopicStore;

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await oidc.close();
  });

  /** @param idp mock IdP setup; UI_CLIENT is granted the global `mcp:access` unless overridden. */
  async function start(
    extra: Record<string, string> = {},
    idp: { grants?: Record<string, string>; idClaims?: Record<string, Record<string, unknown>> } = {},
    vault?: FakeVault,
    webDist: string = dist,
  ): Promise<void> {
    oidc = await startOidcMock({
      ...idp,
      grants: { [UI_CLIENT]: 'mcp:access', ...idp.grants },
    });
    const registry = new AdapterRegistry();
    if (vault) registry.register(vault as never);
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
    server = await startHttpServer(ctx, { webDist });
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
    // The access scope is asked for by name, against the API it belongs to — a custom scope is
    // not grantable without the resource, and an unrequested one is never granted at all.
    expect(target.searchParams.get('scope')).toBe('openid mcp:access');
    expect(target.searchParams.get('resource')).toBe(oidc.resource);
    expect(res.headers.getSetCookie()[0]).toContain('ui_oidc=');
    expect(res.headers.getSetCookie()[0]).toContain('HttpOnly');
  });

  it('completes the code exchange and serves the shell + data with the session', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT });
    seed();
    const session = await login();
    const shell = await fetch(`${base}/ui/classic`, { headers: { cookie: session } });
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain('taxonomy graph');
    const api = await fetch(`${base}/ui/api/graph`, { headers: { cookie: session } });
    expect(api.status).toBe(200);
  });

  it('restores the page and query string (e.g. /ui/graph?scope=) after the login round-trip', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT });
    const roundTrip = async (page: string) => {
      const shell = await fetch(`${base}${page}`, { redirect: 'manual' });
      const flowCookie = shell.headers.getSetCookie()[0]!.split(';')[0]!;
      const authorize = await fetch(shell.headers.get('location')!, { redirect: 'manual' });
      const cb = authorize.headers.get('location')!.replace(new URL(oidc.resource).origin, base);
      const callback = await fetch(cb, { redirect: 'manual', headers: { cookie: flowCookie } });
      return callback.headers.get('location');
    };
    expect(await roundTrip('/ui?scope=work')).toBe('/ui?scope=work');
    expect(await roundTrip('/ui/graph?scope=work')).toBe('/ui/graph?scope=work');
    // A path that could leave the origin is never restored.
    expect(await roundTrip('/ui//evil.example/x')).toBe('/ui');
  });

  it('seals the token topic scope into the session (provider-driven view)', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT }, { idClaims: { [UI_CLIENT]: { topic_scope: 'work' } } });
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
    await start({ OAUTH_AUDIENCE: UI_CLIENT }, { idClaims: { [UI_CLIENT]: { topic_scope: 'work' } } });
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

  it('?client= signs in as another configured audience client, sealing ITS scope', async () => {
    await start(
      { OAUTH_AUDIENCE: `${UI_CLIENT}, work-ui` },
      { grants: { 'work-ui': 'mcp:access' }, idClaims: { 'work-ui': { topic_scope: 'work' } } },
    );
    seed();
    // Default (first) client: global mcp:access, no topic_scope → unscoped view.
    const personal = await login();
    const full = await fetch(`${base}/ui/api/graph`, { headers: { cookie: personal } });
    const fullIds = ((await full.json()) as { nodes: Array<{ id: string }> }).nodes.map((n) => n.id);
    expect(fullIds).toContain('topic:personal');
    // ?client=work-ui: the session runs as the scoped client → only its topics exist.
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

  it('/ui/api/health serves the vault lint (cached) to an unscoped session and 403s a scoped one', async () => {
    const vault = new FakeVault(new Map([['work/a.md', '---\ndomain: [work]\n---\n[[gone]]']]));
    await start({ OAUTH_AUDIENCE: `${UI_CLIENT}, work-ui` }, {
      grants: { 'work-ui': 'mcp:access' },
      idClaims: { 'work-ui': { topic_scope: 'work' } },
    }, vault);
    seed();
    const full = await login();
    const res = await fetch(`${base}/ui/api/health`, { headers: { cookie: full } });
    expect(res.status).toBe(200);
    const report = (await res.json()) as { notes: number; counts: { dead_links: number } };
    expect(report.notes).toBe(1);
    expect(report.counts.dead_links).toBe(1);
    const reads = vault.reads;
    await fetch(`${base}/ui/api/health`, { headers: { cookie: full } });
    expect(vault.reads).toBe(reads); // second call within 10 minutes: served from cache
    const scoped = await fetch(`${base}/ui/api/health`, { headers: { cookie: await login('?client=work-ui') } });
    expect(scoped.status).toBe(403);
    expect((await fetch(`${base}/ui/api/health`)).status).toBe(401);
  });

  it('/ui/api/status serves the brain overview to an unscoped session and 403s a scoped one', async () => {
    await start({ OAUTH_AUDIENCE: `${UI_CLIENT}, work-ui` }, {
      grants: { 'work-ui': 'mcp:access' },
      idClaims: { 'work-ui': { topic_scope: 'work' } },
    }, new FakeVault(new Map()));
    seed();
    const full = await login();
    const res = await fetch(`${base}/ui/api/status`, { headers: { cookie: full } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { services: unknown[]; tools: { daily: unknown[] }; brain: { version: string } };
    expect(body.services).toHaveLength(1);
    expect(body.tools.daily).toHaveLength(30);
    expect(body.brain.version).toBeTruthy();
    const scoped = await fetch(`${base}/ui/api/status`, { headers: { cookie: await login('?client=work-ui') } });
    expect(scoped.status).toBe(403);
    expect((await fetch(`${base}/ui/api/status`)).status).toBe(401);
  });

  it('a client the IdP granted no mcp:access sees an empty view, never the full brain', async () => {
    // The login asks for `mcp:access`; an AS grants requested ∩ allowed, so an ungranted client
    // comes back with `openid` alone — and that seals an empty view, not a full one.
    await start({ OAUTH_AUDIENCE: UI_CLIENT }, { grants: { [UI_CLIENT]: '' } });
    seed();
    const session = await login();
    const res = await fetch(`${base}/ui/api/graph`, { headers: { cookie: session } });
    const graph = (await res.json()) as { nodes: Array<{ id: string }> };
    expect(graph.nodes.filter((n) => n.id.startsWith('topic:'))).toEqual([]);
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

  it('proxies /ui/runner to the runner for an unscoped session (link shown, prefix stripped)', async () => {
    const seen: Array<{ method: string; url: string; body: string; graph: string | undefined }> = [];
    const runner = http.createServer((rq, rs) => {
      let body = '';
      rq.on('data', (c: Buffer) => (body += c.toString()));
      rq.on('end', () => {
        seen.push({ method: rq.method!, url: rq.url!, body, graph: rq.headers['x-brain-graph-url'] as string | undefined });
        rs.writeHead(200, { 'Content-Type': 'text/html' });
        rs.end('runner-page');
      });
    });
    await new Promise<void>((r) => runner.listen(0, () => r()));
    const runnerUrl = `http://127.0.0.1:${(runner.address() as AddressInfo).port}`;
    try {
      await start({ OAUTH_AUDIENCE: UI_CLIENT, RUNNER_URL: runnerUrl });
      const session = await login();
      // The graph shell advertises the jobs link to this (unscoped) viewer.
      const shell = await fetch(`${base}/ui/classic`, { headers: { cookie: session } });
      expect(await shell.text()).toContain('href="/ui/runner/"');
      // GET is proxied with the prefix stripped and the graph back-link header attached…
      const page = await fetch(`${base}/ui/runner/`, { headers: { cookie: session } });
      expect(page.status).toBe(200);
      expect(await page.text()).toBe('runner-page');
      // …and POST bodies pass through untouched.
      const posted = await fetch(`${base}/ui/runner/jobs/x/run`, {
        method: 'POST',
        headers: { cookie: session, 'content-type': 'application/json' },
        body: '{"a":1}',
      });
      expect(posted.status).toBe(200);
      expect(seen[0]).toMatchObject({ method: 'GET', url: '/', graph: '/ui' });
      expect(seen[1]).toMatchObject({ method: 'POST', url: '/jobs/x/run', body: '{"a":1}' });
      // No session → sign in on the graph first (never an open proxy).
      const anon = await fetch(`${base}/ui/runner/`, { redirect: 'manual' });
      expect(anon.status).toBe(302);
      expect(anon.headers.get('location')).toBe('/ui');
      // Bare /ui/runner normalizes to the trailing-slash form (relative URLs on the page).
      const bare = await fetch(`${base}/ui/runner`, { redirect: 'manual', headers: { cookie: session } });
      expect(bare.status).toBe(302);
      expect(bare.headers.get('location')).toBe('/ui/runner/');
    } finally {
      await new Promise<void>((r) => runner.close(() => r()));
    }
  });

  it('refuses /ui/runner to a managed (scoped) session and hides the jobs link', async () => {
    await start(
      {
        OAUTH_AUDIENCE: UI_CLIENT,
        RUNNER_URL: 'http://127.0.0.1:9', // must never be reached
      },
      { idClaims: { [UI_CLIENT]: { topic_scope: 'work' } } },
    );
    seed();
    const session = await login();
    const page = await fetch(`${base}/ui/runner/`, { headers: { cookie: session } });
    expect(page.status).toBe(403);
    const posted = await fetch(`${base}/ui/runner/jobs/x/run`, { method: 'POST', headers: { cookie: session } });
    expect(posted.status).toBe(403);
    const shell = await fetch(`${base}/ui/classic`, { headers: { cookie: session } });
    expect(await shell.text()).not.toContain('/ui/runner/');
  });

  it('404s /ui/runner when RUNNER_URL is not configured', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT });
    const session = await login();
    const page = await fetch(`${base}/ui/runner/`, { headers: { cookie: session } });
    expect(page.status).toBe(404);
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

  it('serves the built app at /ui and client routes behind the session, classic page at /ui/classic', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT });
    for (const p of ['/ui', '/ui/', '/ui/agenda']) {
      const anon = await fetch(`${base}${p}`, { redirect: 'manual' });
      expect(anon.status).toBe(302); // no session → IdP
    }
    const session = await login();
    for (const p of ['/ui', '/ui/agenda', '/ui/graph/deep']) {
      const res = await fetch(`${base}${p}`, { headers: { cookie: session } });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.text()).toContain('NEW-APP');
      expect(res.headers.get('content-security-policy-report-only')).toBe(
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self'; " +
          "font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
      );
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('same-origin');
    }
    const classic = await fetch(`${base}/ui/classic`, { headers: { cookie: session } });
    expect(classic.headers.get('content-security-policy-report-only')).toBeNull(); // inline scripts: no CSP
    expect(await classic.text()).toContain('taxonomy graph');
    expect((await fetch(`${base}/ui/classic`, { redirect: 'manual' })).status).toBe(302);
    // Not client routes: the callback without IdP flow, and unknown api paths.
    expect((await fetch(`${base}/ui/api/nope`, { headers: { cookie: session } })).status).toBe(404);
  });

  it('serves /ui/assets without a session, with type, nosniff and immutable cache', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT });
    const res = await fetch(`${base}/ui/assets/app-abc.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await res.text()).toBe('console.log(1)');
  });

  it('refuses anything that leaves the assets folder or has an unknown type', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT });
    for (const p of [
      '/ui/assets/../secret.js',
      '/ui/assets/%2e%2e%2fsecret.js',
      '/ui/assets/%2e%2e/secret.js',
      '/ui/assets/..%2Fsecret.js',
      '/ui/assets/sub%2Fapp-abc.js',
      '/ui/assets/..\\secret.js',
      '/ui/assets/..%5Csecret.js',
      '/ui/assets/app-abc.js%00.css',
      '/ui/assets/%2Fetc%2Fpasswd',
      '/ui/assets/notes.txt',
      '/ui/assets/missing.js',
      '/ui/assets/',
      '/ui/assets/%ZZ',
    ]) {
      const r = await raw(base, p);
      expect(r.body, p).not.toContain('SECRET');
      expect(r.body, p).not.toBe('nope');
      expect([302, 404], p).toContain(r.status); // a normalised `..` lands on a gated page route
    }
  });

  it('/ui/api/me tells the app what to show', async () => {
    await start({ OAUTH_AUDIENCE: `${UI_CLIENT}, work-ui`, RUNNER_URL: 'http://127.0.0.1:9' }, { idClaims: { 'work-ui': { topic_scope: 'work' } }, grants: { 'work-ui': 'mcp:access' } });
    seed();
    const full = await (await fetch(`${base}/ui/api/me`, { headers: { cookie: await login() } })).json();
    expect(full).toEqual({ unscoped: true, runner: true, scope: null });
    const scoped = await (await fetch(`${base}/ui/api/me`, { headers: { cookie: await login('?client=work-ui') } })).json();
    expect(scoped).toEqual({ unscoped: false, runner: false, scope: ['work'] });
    // a narrowed (?scope=) view of an unscoped grant is not the unscoped view: no runner tabs
    const narrowed = await (await fetch(`${base}/ui/api/me?scope=work`, { headers: { cookie: await login() } })).json();
    expect(narrowed).toEqual({ unscoped: false, runner: false, scope: ['work'] });
    expect((await fetch(`${base}/ui/api/me`)).status).toBe(401);
  });

  it('answers 503 (not a crash) when the web app is not built', async () => {
    await start({ OAUTH_AUDIENCE: UI_CLIENT }, {}, undefined, join(dist, 'nothing-here'));
    const session = await login();
    const res = await fetch(`${base}/ui`, { headers: { cookie: session } });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('not built');
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/ui/classic`, { headers: { cookie: session } })).status).toBe(200);
  });
});
