import { describe, it, expect, afterEach, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { loadWebConfig } from './config.js';
import { startIdp, type Idp } from './test/idp.js';
import { MEDIA, startFakeBrain, startFakeRunner } from './test/fakes.js';

const CLIENT = 'brain-ui';
const ORIGIN = 'https://brain.example.com';
const RESOURCE = `${ORIGIN}/mcp`;

// A built app, as Vite would leave it: index.html, one asset, one file outside assets/.
const dist = mkdtempSync(join(tmpdir(), 'web-dist-'));
mkdirSync(join(dist, 'assets'));
writeFileSync(join(dist, 'index.html'), '<!doctype html><html lang="en"><title>NEW-APP</title>');
writeFileSync(join(dist, 'assets', 'app-abc.js'), 'console.log(1)');
writeFileSync(join(dist, 'assets', 'notes.txt'), 'nope');
writeFileSync(join(dist, 'secret.js'), 'SECRET');
afterAll(() => rmSync(dist, { recursive: true, force: true }));

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

interface Boot {
  base: string;
  idp: Idp;
  brain: Awaited<ReturnType<typeof startFakeBrain>>;
  runner: Awaited<ReturnType<typeof startFakeRunner>>;
  clock: { t: number };
  login(search?: string): Promise<string>;
}

async function boot(o: { clients?: Record<string, string>; refresh?: boolean; expiresIn?: number; runner?: boolean; webDist?: string; audience?: string; badIdToken?: boolean; lang?: string } = {}): Promise<Boot> {
  const idp = await startIdp({
    clients: o.clients ?? { [CLIENT]: 'openid mcp:access', 'work-ui': 'openid mcp:access:work' },
    refresh: o.refresh,
    expiresIn: o.expiresIn,
    badIdToken: o.badIdToken,
  });
  const brain = await startFakeBrain(idp.tokens);
  const runner = await startFakeRunner();
  const clock = { t: Date.now() };
  const cfg = loadWebConfig({
    OAUTH_ISSUER: idp.issuer,
    OAUTH_RESOURCE: RESOURCE,
    OAUTH_AUDIENCE: o.audience ?? `${CLIENT}, work-ui`,
    BRAIN_URL: brain.url,
    RUNNER_URL: o.runner === false ? '' : runner.url,
    WEB_DIST: o.webDist ?? dist,
    APP_LANGUAGE: o.lang ?? '',
  } as NodeJS.ProcessEnv);
  const server = http.createServer(createApp(cfg, { now: () => clock.t }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closers.push(() => new Promise<void>((r) => server.close(() => r())), brain.close, runner.close, idp.close);

  /** The full browser flow: /ui → IdP authorize → /ui/callback → session cookie (`name=value`). */
  async function login(search = ''): Promise<string> {
    const shell = await fetch(`${base}/ui${search}`, { redirect: 'manual' });
    expect(shell.status).toBe(302);
    const flow = shell.headers.getSetCookie()[0]!.split(';')[0]!;
    const authorize = await fetch(shell.headers.get('location')!, { redirect: 'manual' });
    const cb = authorize.headers.get('location')!.replace(ORIGIN, base); // the public origin → this listener
    const callback = await fetch(cb, { redirect: 'manual', headers: { cookie: flow } });
    expect(callback.status).toBe(302);
    return callback.headers.getSetCookie().find((c) => c.startsWith('ui_session='))!.split(';')[0]!;
  }
  return { base, idp, brain, runner, clock, login };
}

/** Options for http.get that keep the path verbatim (a URL string would normalise `..`). */
const hostOf = (base: string) => ({ host: '127.0.0.1', port: Number(new URL(base).port) });

const act = (cookie: string, extra: Record<string, string> = {}) => ({
  cookie,
  origin: ORIGIN,
  'x-sb-action': '1',
  ...extra,
});

describe('sign-in', () => {
  it('redirects an anonymous /ui visit to the IdP: PKCE, scope by name, resource, first client', async () => {
    const { base, idp } = await boot({ audience: `https://brain.example.com/mcp, ${CLIENT}` }); // a URL entry is skipped
    const res = await fetch(`${base}/ui`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    const t = new URL(res.headers.get('location')!);
    expect(t.origin).toBe(idp.issuer);
    expect(t.searchParams.get('client_id')).toBe(CLIENT);
    expect(t.searchParams.get('code_challenge_method')).toBe('S256');
    expect(t.searchParams.get('scope')).toBe('openid mcp:access');
    expect(t.searchParams.get('resource')).toBe(RESOURCE);
    expect(t.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/ui/callback`);
    const cookie = res.headers.getSetCookie()[0]!;
    expect(cookie).toContain('ui_oidc=');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure'); // https public origin
  });

  it('keeps the tokens server-side: the cookie is an opaque id, nothing token-like reaches the browser', async () => {
    const { base, idp, login } = await boot({ refresh: true });
    const shell = await fetch(`${base}/ui`, { redirect: 'manual' });
    const flow = shell.headers.getSetCookie()[0]!.split(';')[0]!;
    const authorize = await fetch(shell.headers.get('location')!, { redirect: 'manual' });
    const callback = await fetch(authorize.headers.get('location')!.replace(ORIGIN, base), { redirect: 'manual', headers: { cookie: flow } });
    const setCookies = callback.headers.getSetCookie();
    const session = setCookies.find((c) => c.startsWith('ui_session='))!;
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/SameSite=Lax/);
    expect([...idp.tokens.keys()].length).toBe(1);
    const everything = JSON.stringify([...callback.headers.entries()]) + (await callback.text());
    expect(everything).not.toMatch(/at-\d|rt-\d/);
    const app = await fetch(`${base}/ui`, { headers: { cookie: await login() } });
    expect(JSON.stringify([...app.headers.entries()]) + (await app.text())).not.toMatch(/at-\d|rt-\d/);
  });

  it('serves the app in APP_LANGUAGE (English by default) through <html lang>', async () => {
    const en = await boot();
    expect(await (await fetch(`${en.base}/ui`, { headers: { cookie: await en.login() } })).text()).toContain('<html lang="en">');
    const fr = await boot({ lang: 'fr' });
    expect(await (await fetch(`${fr.base}/ui`, { headers: { cookie: await fr.login() } })).text()).toContain('<html lang="fr">');
  });

  it('serves the app behind the session, with the CSP and security headers', async () => {
    const { base, login } = await boot();
    for (const p of ['/ui', '/ui/', '/ui/agenda']) expect((await fetch(`${base}${p}`, { redirect: 'manual' })).status, p).toBe(302);
    const session = await login();
    for (const p of ['/ui', '/ui/agenda', '/ui/graph/deep']) {
      const res = await fetch(`${base}${p}`, { headers: { cookie: session } });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.text()).toContain('NEW-APP');
      expect(res.headers.get('content-security-policy-report-only')).toBeNull(); // enforced, not only reported
      expect(res.headers.get('content-security-policy')).toBe(
        "default-src 'self'; script-src 'self'; style-src 'self' 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='; img-src 'self' data: blob:; media-src 'self'; " +
          "font-src 'self'; connect-src 'self'; frame-src https://www.youtube-nocookie.com; object-src 'none'; base-uri 'self'; " +
          "frame-ancestors 'none'; form-action 'self'",
      );
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('same-origin');
    }
  });

  it('restores the page and query string after the login round trip, never an off-origin path', async () => {
    const { base, idp } = await boot();
    void idp;
    const roundTrip = async (page: string) => {
      const shell = await fetch(`${base}${page}`, { redirect: 'manual' });
      const flow = shell.headers.getSetCookie()[0]!.split(';')[0]!;
      const authorize = await fetch(shell.headers.get('location')!, { redirect: 'manual' });
      const cb = authorize.headers.get('location')!.replace(ORIGIN, base);
      return (await fetch(cb, { redirect: 'manual', headers: { cookie: flow } })).headers.get('location');
    };
    expect(await roundTrip('/ui?scope=work')).toBe('/ui?scope=work');
    expect(await roundTrip('/ui/graph?scope=work')).toBe('/ui/graph?scope=work');
    expect(await roundTrip('/ui//evil.example/x')).toBe('/ui');
  });

  it('?client= signs in as another configured client; unknown falls back to the default', async () => {
    const { base, login } = await boot();
    const work = await login('?client=work-ui');
    expect(await (await fetch(`${base}/ui/api/me`, { headers: { cookie: work } })).json()).toMatchObject({ unscoped: false });
    expect(await (await fetch(`${base}/ui/api/me`, { headers: { cookie: await login() } })).json()).toMatchObject({ unscoped: true });
    const fallback = await fetch(`${base}/ui?client=not-configured`, { redirect: 'manual' });
    expect(new URL(fallback.headers.get('location')!).searchParams.get('client_id')).toBe(CLIENT);
  });

  it('fails closed: bad state, no flow cookie, forged cookie, wrong ID-token audience, refused exchange', async () => {
    const { base } = await boot();
    const shell = await fetch(`${base}/ui`, { redirect: 'manual' });
    const flow = shell.headers.getSetCookie()[0]!.split(';')[0]!;
    const authorize = await fetch(shell.headers.get('location')!, { redirect: 'manual' });
    const cb = new URL(authorize.headers.get('location')!.replace(ORIGIN, base));
    const forged = new URL(cb);
    forged.searchParams.set('state', 'forged-state');
    expect((await fetch(forged, { redirect: 'manual', headers: { cookie: flow } })).status).toBe(403);
    expect((await fetch(cb, { redirect: 'manual' })).status).toBe(403); // no flow cookie
    expect((await fetch(cb, { redirect: 'manual', headers: { cookie: flow.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) } })).status).toBe(403);
    const res = await fetch(cb, { redirect: 'manual', headers: { cookie: flow } });
    expect(res.status).toBe(302); // the genuine one still works…
    expect((await fetch(cb, { redirect: 'manual', headers: { cookie: flow } })).status).toBe(403); // …once: the code is spent

    const bad = await boot({ badIdToken: true });
    const s2 = await fetch(`${bad.base}/ui`, { redirect: 'manual' });
    const a2 = await fetch(s2.headers.get('location')!, { redirect: 'manual' });
    const c2 = await fetch(a2.headers.get('location')!.replace(ORIGIN, bad.base), { redirect: 'manual', headers: { cookie: s2.headers.getSetCookie()[0]!.split(';')[0]! } });
    expect(c2.status).toBe(403);
    expect(c2.headers.getSetCookie().some((c) => c.startsWith('ui_session='))).toBe(false);
  });

  it('rejects an unknown or tampered session cookie (302 the shell, 401 the api)', async () => {
    const { base, login } = await boot();
    const forged = (await login()).replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    expect((await fetch(`${base}/ui`, { redirect: 'manual', headers: { cookie: forged } })).status).toBe(302);
    expect((await fetch(`${base}/ui/api/graph`, { headers: { cookie: forged } })).status).toBe(401);
    expect((await fetch(`${base}/ui/api/graph`)).status).toBe(401);
    expect((await fetch(`${base}/ui/media/a/b.mp4`)).status).toBe(401);
  });
});

describe('forwarding to the brain', () => {
  it('sends the session token as a bearer and passes path, query and body through', async () => {
    const { base, brain, idp, login } = await boot();
    const cookie = await login();
    const res = await fetch(`${base}/ui/api/graph?scope=work/proj`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ scope: 'openid mcp:access', query: '?scope=work/proj' });
    const call = brain.seen.find((s) => s.url.startsWith('/ui/api/graph'))!;
    expect(call.url).toBe('/ui/api/graph?scope=work/proj');
    expect(call.headers.authorization).toBe(`Bearer ${[...idp.tokens.keys()][0]}`);
    expect(call.headers.cookie).toBeUndefined(); // the browser's cookie never travels on
  });

  it('a brain 404 and a scoped token pass straight through (the brain is the authority)', async () => {
    const { base, login } = await boot();
    const work = await login('?client=work-ui');
    expect((await fetch(`${base}/ui/api/nope`, { headers: { cookie: work } })).status).toBe(404);
    expect(await (await fetch(`${base}/ui/api/graph`, { headers: { cookie: work } })).json()).toMatchObject({ scope: 'openid mcp:access:work' });
  });

  it('refuses writes on the read routes and unreachable brains answer 502', async () => {
    const { base, brain, login } = await boot();
    const cookie = await login();
    expect((await fetch(`${base}/ui/api/graph`, { method: 'POST', headers: act(cookie) })).status).toBe(405);
    await brain.close();
    closers.splice(closers.indexOf(brain.close), 1);
    expect((await fetch(`${base}/ui/api/graph`, { headers: { cookie } })).status).toBe(502);
  });

  it('forwards only the two veille actions, behind the action gate and an unscoped session', async () => {
    const { base, brain, idp, login } = await boot();
    const cookie = await login();
    const trash = (headers: Record<string, string>, path = '/ui/api/veille/trash') =>
      fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"path":"a.md","confirm":true}' });
    const before = brain.seen.length;
    expect((await trash({ cookie, origin: ORIGIN })).status).toBe(403); // no action header
    expect((await trash({ cookie, origin: 'https://evil.example', 'x-sb-action': '1' })).status).toBe(403);
    expect((await trash({ ...act(cookie), 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await trash({ origin: ORIGIN, 'x-sb-action': '1' })).status).toBe(401); // no session
    expect((await trash({ cookie: await login('?client=work-ui'), origin: ORIGIN, 'x-sb-action': '1' })).status).toBe(403); // managed session
    for (const p of ['/ui/api/graph', '/ui/api/veille', '/ui/api/veille/other', '/ui/api/me', '/ui/media/x.mp4']) {
      expect((await trash(act(cookie), p)).status, p).toBe(405);
    }
    expect((await fetch(`${base}/ui/api/veille/trash`, { method: 'DELETE', headers: act(cookie) })).status).toBe(405);
    expect(brain.seen.slice(before).filter((s) => s.method !== 'GET')).toEqual([]); // nothing reached the brain
    const ok = await trash(act(cookie));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ from: 'a', to: 'b' });
    const call = brain.seen.filter((s) => s.method === 'POST').at(-1)!;
    expect(call).toMatchObject({ url: '/ui/api/veille/trash', body: '{"path":"a.md","confirm":true}' });
    expect(call.headers.authorization).toBe(`Bearer ${[...idp.tokens.keys()][0]}`);
    expect(call.headers.cookie).toBeUndefined();
    const big = await fetch(`${base}/ui/api/veille/restore`, { method: 'POST', headers: act(cookie), body: 'x'.repeat(20_000) }).then((r) => r.status, () => 'closed'); // too large: refused or cut
    expect([413, 'closed']).toContain(big);
    expect(brain.seen.filter((s) => s.url.endsWith('/restore'))).toEqual([]);
  });

  it('a rejected token with no refresh token drops the session: 401 for the app, then a new login', async () => {
    const { base, idp, login } = await boot();
    const cookie = await login();
    expect((await fetch(`${base}/ui/api/graph`, { headers: { cookie } })).status).toBe(200);
    idp.tokens.clear(); // the brain no longer accepts it
    expect((await fetch(`${base}/ui/api/graph`, { headers: { cookie } })).status).toBe(401);
    expect((await fetch(`${base}/ui`, { redirect: 'manual', headers: { cookie } })).status).toBe(302); // back to the IdP
  });

  it('refreshes an expired token before calling, and retries once after a brain 401', async () => {
    const { base, brain, idp, clock, login } = await boot({ refresh: true, expiresIn: 60 });
    const cookie = await login();
    const first = [...idp.tokens.keys()][0]!;
    clock.t += 120_000; // past expiry
    expect((await fetch(`${base}/ui/api/graph`, { headers: { cookie } })).status).toBe(200);
    expect(idp.tokenCalls.at(-1)!.get('grant_type')).toBe('refresh_token');
    const used = brain.seen.at(-1)!.headers.authorization;
    expect(used).not.toBe(`Bearer ${first}`);
    // the brain revokes the current token mid-life: one refresh + retry, then it works again
    idp.tokens.delete(String(used).slice(7));
    expect((await fetch(`${base}/ui/api/graph`, { headers: { cookie } })).status).toBe(200);
    // the IdP refusing the refresh ends the session: 401 for the app, then a new login
    idp.tokens.clear();
    idp.refreshTokens.clear();
    expect((await fetch(`${base}/ui/api/graph`, { headers: { cookie } })).status).toBe(401);
    expect((await fetch(`${base}/ui`, { redirect: 'manual', headers: { cookie } })).status).toBe(302);
  });

  it('passes Range / Content-Range / Accept-Ranges / Content-Length through for media', async () => {
    const { base, brain, login } = await boot();
    const cookie = await login();
    const full = await fetch(`${base}/ui/media/Bookmarks/media/a.mp4`, { headers: { cookie } });
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('video/mp4');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('content-length')).toBe('100');
    expect(Buffer.from(await full.arrayBuffer())).toEqual(MEDIA);
    const part = await fetch(`${base}/ui/media/Bookmarks/media/a.mp4`, { headers: { cookie, range: 'bytes=10-19' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 10-19/100');
    expect(part.headers.get('content-length')).toBe('10');
    expect([...Buffer.from(await part.arrayBuffer())]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    expect(brain.seen.at(-1)!.headers.range).toBe('bytes=10-19');
  });

  it('refuses dot segments in media paths before they reach the brain', async () => {
    const { base, brain, login } = await boot();
    const cookie = await login();
    const before = brain.seen.length;
    for (const p of [
      '/ui/media/Bookmarks/../_Private/x.jpg', '/ui/media/%2e%2e/etc/x.jpg', '/ui/media/a/%2E%2E/b.jpg',
      '/ui/media/..\\..\\mcp', '/ui/media/a%5C..%5C..%5Cmcp', '/ui/api/..\\..\\health',
    ]) {
      const status = await new Promise<number>((resolve, reject) => {
        http.get({ ...hostOf(base), path: p, headers: { cookie } }, (r) => { r.resume(); resolve(r.statusCode!); }).on('error', reject);
      });
      expect([400, 404], p).toContain(status); // refused, or (api routes match the normalized path) never routed
    }
    expect(brain.seen.length).toBe(before); // either way nothing reached the brain
  });

  it('/ui/api/me adds `runner` for an unscoped session only, and only when RUNNER_URL is set', async () => {
    const { base, login } = await boot();
    const get = async (path: string, cookie: string) => (await fetch(`${base}${path}`, { headers: { cookie } })).json();
    expect(await get('/ui/api/me', await login())).toEqual({ unscoped: true, runner: true, scope: null });
    expect(await get('/ui/api/me', await login('?client=work-ui'))).toEqual({ unscoped: false, runner: false, scope: ['work'] });
    const none = await boot({ runner: false });
    expect(await (await fetch(`${none.base}/ui/api/me`, { headers: { cookie: await none.login() } })).json()).toMatchObject({ runner: false });
  });
});

describe('runner proxy and the action gate', () => {
  it('proxies an unscoped session: prefix stripped, honest forwarded proto, POST body intact', async () => {
    const { base, runner, login } = await boot();
    const cookie = await login();
    const page = await fetch(`${base}/ui/runner/jobs?x=1`, { headers: { cookie, 'x-forwarded-proto': 'https' } });
    expect(page.status).toBe(200);
    expect(await page.text()).toBe('runner-page');
    const posted = await fetch(`${base}/ui/runner/jobs/x/run`, {
      method: 'POST',
      headers: { ...act(cookie), 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
      body: '{"a":1}',
    });
    expect(posted.status).toBe(200);
    expect(runner.seen[0]).toMatchObject({ method: 'GET', url: '/jobs?x=1' });
    expect(runner.seen[0]!.headers['x-brain-graph-url']).toBeUndefined();
    expect(runner.seen[0]!.headers['x-forwarded-proto']).toBe('https');
    expect(runner.seen[1]).toMatchObject({ method: 'POST', url: '/jobs/x/run', body: '{"a":1}' });
    expect(runner.seen[1]!.headers['x-sb-action']).toBeUndefined(); // gate headers stay here
    expect(runner.seen[1]!.headers.cookie).toBeUndefined();
    // no forwarded proto in = none out (the runner's TLS check must see the truth)
    await fetch(`${base}/ui/runner/`, { headers: { cookie } });
    expect(runner.seen[2]!.headers['x-forwarded-proto']).toBeUndefined();
  });

  it('sends an anonymous visitor to sign in, never an open proxy', async () => {
    const { base, runner } = await boot();
    const anon = await fetch(`${base}/ui/runner/`, { redirect: 'manual' });
    expect(anon.status).toBe(302);
    expect(anon.headers.get('location')).toBe('/ui');
    expect((await fetch(`${base}/ui/runner/jobs/x/run`, { method: 'POST', headers: { origin: ORIGIN, 'x-sb-action': '1' } })).status).toBe(401);
    expect(runner.seen).toEqual([]);
  });

  it('refuses a scoped session everywhere on /ui/runner and never reaches the runner', async () => {
    const { base, runner, login } = await boot();
    const work = await login('?client=work-ui');
    expect((await fetch(`${base}/ui/runner/`, { headers: { cookie: work } })).status).toBe(403);
    expect((await fetch(`${base}/ui/runner/jobs/x/run`, { method: 'POST', headers: act(work) })).status).toBe(403);
    expect(runner.seen).toEqual([]);
  });

  it('404s /ui/runner when RUNNER_URL is not set', async () => {
    const { base, login } = await boot({ runner: false });
    expect((await fetch(`${base}/ui/runner/`, { headers: { cookie: await login() } })).status).toBe(404);
  });

  it('the action gate refuses a missing header, a foreign or missing origin, a cross-site fetch', async () => {
    const { base, runner, login } = await boot();
    const cookie = await login();
    const post = (headers: Record<string, string>) => fetch(`${base}/ui/runner/jobs/x/run`, { method: 'POST', headers, body: '{}' });
    expect((await post({ cookie, origin: ORIGIN })).status).toBe(403); // no action header
    expect((await post({ cookie, origin: ORIGIN, 'x-sb-action': 'yes' })).status).toBe(403); // wrong value
    expect((await post({ cookie, 'x-sb-action': '1' })).status).toBe(403); // no Origin
    expect((await post({ cookie, origin: 'https://evil.example', 'x-sb-action': '1' })).status).toBe(403);
    expect((await post({ ...act(cookie), 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post({ ...act(cookie), 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect(runner.seen).toEqual([]);
    expect((await post({ ...act(cookie), 'sec-fetch-site': 'same-origin' })).status).toBe(200);
    for (const m of ['PUT', 'PATCH', 'DELETE']) {
      expect((await fetch(`${base}/ui/runner/x`, { method: m, headers: { cookie, origin: ORIGIN } })).status, m).toBe(403);
    }
  });
});

describe('static files and health', () => {
  it('serves /ui/assets without a session, with type, nosniff and immutable cache', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/ui/assets/app-abc.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await res.text()).toBe('console.log(1)');
  });

  it('refuses anything that leaves the assets folder or has an unknown type', async () => {
    const { base } = await boot();
    for (const p of [
      '/ui/assets/../secret.js', '/ui/assets/%2e%2e%2fsecret.js', '/ui/assets/%2e%2e/secret.js', '/ui/assets/..%2Fsecret.js',
      '/ui/assets/sub%2Fapp-abc.js', '/ui/assets/..\\secret.js', '/ui/assets/..%5Csecret.js', '/ui/assets/app-abc.js%00.css',
      '/ui/assets/%2Fetc%2Fpasswd', '/ui/assets/notes.txt', '/ui/assets/missing.js', '/ui/assets/', '/ui/assets/%ZZ',
    ]) {
      const r = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        http.get({ ...hostOf(base), path: p }, (res) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c.toString()));
          res.on('end', () => resolve({ status: res.statusCode!, body }));
        }).on('error', reject);
      });
      expect(r.body, p).not.toContain('SECRET');
      expect(r.body, p).not.toBe('nope');
      expect([302, 404], p).toContain(r.status); // a normalised `..` lands on a gated page route
    }
  });

  it('answers 503 (not a crash) when the app is not built, and /ui/healthz needs no session', async () => {
    const { base, login } = await boot({ webDist: join(dist, 'nothing-here') });
    const res = await fetch(`${base}/ui`, { headers: { cookie: await login() } });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('not built');
    const health = await fetch(`${base}/ui/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });
  });

  it('knows nothing outside /ui', async () => {
    const { base } = await boot();
    expect((await fetch(`${base}/`, { redirect: 'manual' })).status).toBe(404);
    expect((await fetch(`${base}/mcp`, { method: 'POST' })).status).toBe(404);
  });
});

describe('sign-out', () => {
  it('ends the session on the server and clears the cookie; only through the action gate', async () => {
    const { base, login } = await boot();
    const session = await login();
    const post = (headers: Record<string, string>) => fetch(`${base}/ui/logout`, { method: 'POST', headers });

    // A cross-site page cannot sign the user out, and a GET does nothing.
    expect((await post({ cookie: session, origin: 'https://evil.example', 'x-sb-action': '1' })).status).toBe(403);
    expect((await post({ cookie: session, origin: ORIGIN })).status).toBe(403);
    expect((await fetch(`${base}/ui/logout`, { headers: { cookie: session }, redirect: 'manual' })).status).toBe(405);
    expect((await post({ origin: ORIGIN, 'x-sb-action': '1' })).status).toBe(401);
    expect((await fetch(`${base}/ui/api/me`, { headers: { cookie: session } })).status).toBe(200);

    const out = await post(act(session));
    expect(out.status).toBe(200);
    expect(out.headers.getSetCookie()[0]).toMatch(/^ui_session=; Max-Age=0; .*HttpOnly/);
    // The old cookie is worth nothing: the session, and the tokens it held, are gone.
    expect((await fetch(`${base}/ui/api/me`, { headers: { cookie: session } })).status).toBe(401);
    expect((await fetch(`${base}/ui`, { headers: { cookie: session }, redirect: 'manual' })).status).toBe(302);
  });

  it('the signed-out page is public and does not bounce through the IdP', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/ui/signed-out`, { redirect: 'manual' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('href="/ui"');
  });
});
