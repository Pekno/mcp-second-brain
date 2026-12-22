import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { WebConfig } from './config.js';
import { authorizeAction, isStateChanging } from './gate.js';
import { log } from './logging.js';
import { createOidc, cookieAttrs, type Oidc } from './oidc.js';
import { SESSION_COOKIE, createSessionStore, readCookie, type Session, type SessionStore } from './session.js';
import { APP_HEADERS, WEB_NOT_BUILT_HTML, notFound, readIndex, serveAsset } from './static.js';

/**
 * The web container: serves the built app, runs the browser sign-in, and forwards to the brain
 * (/ui/api, /ui/media — with the session's access token as a bearer, so the brain applies the
 * token's topic scope itself) and, for unscoped sessions, to the runner's JSON/action API (/ui/runner).
 * No gate lives here except the action gate (gate.ts): the brain stays the authority on scope.
 */
export interface AppDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  oidc?: Oidc;
  sessions?: SessionStore;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ACTION_BODY_BYTES = 16 * 1024;
/** The brain write routes the browser may reach (all behind the action gate). */
const BRAIN_ACTIONS = new Set(['/ui/api/veille/trash', '/ui/api/veille/restore']);
const GRANT_TTL_MS = 60_000;
const EXPIRY_SKEW_MS = 10_000;
/** Brain response headers the browser needs (ranges for video seeking, caching). Nothing else leaks through. */
const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'etag', 'last-modified'];
const FORWARD_REQUEST_HEADERS = ['range', 'if-range', 'if-none-match', 'accept'];

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(payload));
}

const SIGNED_OUT_HTML = (lang: 'fr' | 'en'): string =>
  `<!doctype html><html lang="${lang}"><meta charset="utf-8"><title>Second Brain</title>` +
  `<p style="font-family:system-ui;padding:2rem">${lang === 'fr' ? 'Vous êtes déconnecté. <a href="/ui">Se reconnecter</a>.' : 'You are signed out. <a href="/ui">Sign in again</a>.'}</p>`;

const DENIED_HTML =
  '<!doctype html><meta charset="utf-8"><title>Second Brain</title>' +
  '<p style="font-family:system-ui;padding:2rem">Access not allowed. <a href="/ui">Try again</a>.</p>';

function readBody(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        req.destroy();
        reject(new Error('request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createApp(cfg: WebConfig, deps: AppDeps = {}): http.RequestListener {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const oidc = deps.oidc ?? createOidc(cfg, { fetchImpl, now });
  const sessions = deps.sessions ?? createSessionStore(now);
  const attrs = cookieAttrs(cfg.origin);

  /** Refresh the session's tokens (single-flight). False = the session is over and has been dropped. */
  function refresh(s: Session): Promise<boolean> {
    if (!s.refreshToken) {
      sessions.delete(s.id);
      return Promise.resolve(false);
    }
    s.refreshing ??= oidc.refresh(s.clientId, s.refreshToken).then((t) => {
      s.refreshing = undefined;
      if (!t) {
        sessions.delete(s.id);
        return false;
      }
      s.accessToken = t.accessToken;
      s.refreshToken = t.refreshToken;
      s.expiresAt = t.expiresAt;
      s.grant = undefined; // a new token may carry another scope
      return true;
    });
    return s.refreshing;
  }

  /**
   * Call the brain with the session's bearer: refresh a token about to expire first, and once on a
   * 401. Null = the session cannot continue (it is dropped; the caller answers 401 → re-login).
   */
  async function asUser(s: Session, call: (token: string) => Promise<Response>): Promise<Response | null> {
    if (s.expiresAt - EXPIRY_SKEW_MS <= now() && !(await refresh(s))) return null;
    let r = await call(s.accessToken);
    if (r.status === 401) {
      await r.body?.cancel();
      if (!(await refresh(s))) return null;
      r = await call(s.accessToken);
      if (r.status === 401) {
        await r.body?.cancel();
        sessions.delete(s.id);
        return null;
      }
    }
    return r;
  }

  const brainGet = (s: Session, pathAndQuery: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    asUser(s, (token) =>
      fetchImpl(cfg.brainUrl + pathAndQuery, { headers: { ...headers, authorization: `Bearer ${token}` }, redirect: 'manual', signal }),
    );

  /** The brain's verdict on whether this session holds the global grant (cached a minute). undefined = session over. */
  async function isUnscoped(s: Session): Promise<boolean | undefined> {
    if (s.grant && now() - s.grant.at < GRANT_TTL_MS) return s.grant.unscoped;
    const r = await brainGet(s, '/ui/api/me').catch(() => undefined);
    if (r === null) return undefined;
    // Brain unreachable or odd answer: fail closed, but do not cache it.
    const body = r && r.ok ? ((await r.json().catch(() => null)) as { unscoped?: unknown } | null) : null;
    if (r && !r.ok) await r.body?.cancel();
    const unscoped = body?.unscoped === true;
    if (body) s.grant = { unscoped, at: now() };
    return unscoped;
  }

  /** Stream an upstream response to the browser (status + the whitelisted headers). */
  async function relay(upstream: Response, res: ServerResponse): Promise<void> {
    const headers: Record<string, string> = { 'X-Content-Type-Options': 'nosniff' };
    for (const h of PASS_HEADERS) {
      const v = upstream.headers.get(h);
      if (v !== null) headers[h] = v;
    }
    res.writeHead(upstream.status, headers);
    if (!upstream.body) return void res.end();
    await pipeline(Readable.fromWeb(upstream.body as never), res);
  }

  async function handleBrainRoute(req: IncomingMessage, res: ServerResponse, url: URL, session: Session | undefined): Promise<void> {
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    const rawPath = (req.url ?? '').split('?')[0]!;
    if (isStateChanging(req.method)) {
      // The brain's only write routes; every other state-changing call under /ui/api and /ui/media stays refused.
      if (req.method !== 'POST' || !BRAIN_ACTIONS.has(rawPath)) return sendJson(res, 405, { error: 'method not allowed' });
      // Unscoped only: the brain would scope a managed session itself, but trashing is the owner's housekeeping,
      // so a managed (narrowed) UI session never gets the action (fail-closed, and the app hides the button).
      const gate = await authorizeAction(req, { origin: cfg.origin, session, need: 'unscoped', isUnscoped: () => isUnscoped(session) });
      if (!gate.ok) return sendJson(res, gate.status, { error: gate.error });
      const body = await readBody(req, MAX_ACTION_BODY_BYTES).catch(() => null);
      if (!body) return sendJson(res, 413, { error: 'request body too large' });
      const upstream = await asUser(session, (token) =>
        fetchImpl(cfg.brainUrl + (req.url ?? rawPath), { method: 'POST', body, redirect: 'manual', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } }),
      ).catch((e: Error) => (log.warn('brain unreachable', { error: e.message }), undefined));
      if (upstream === null) return sendJson(res, 401, { error: 'unauthorized' });
      if (!upstream) return sendJson(res, 502, { error: 'brain unreachable' });
      return relay(upstream, res).catch(() => void (res.writableEnded || res.destroy()));
    }
    // The brain parses media paths from the raw URL so `..` reaches its path guard; fetch would
    // collapse dot segments before it got there, so refuse them here.
    if (/(^|\/)(\.|%2e){1,2}(\/|$)/i.test(rawPath) || /\\|%5c|%00/i.test(rawPath)) return sendJson(res, 400, { error: 'bad_request' });
    // Belt and braces: whatever fetch makes of the path must still be one of the two brain prefixes.
    if (!/^\/ui\/(api|media)\//.test(new URL(rawPath, 'http://brain').pathname)) return sendJson(res, 400, { error: 'bad_request' });
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const headers: Record<string, string> = {};
    for (const h of FORWARD_REQUEST_HEADERS) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    const upstream = await brainGet(session, (req.url ?? url.pathname), headers, abort.signal).catch((e: Error) => {
      if (!abort.signal.aborted) log.warn('brain unreachable', { error: e.message });
      return undefined;
    });
    if (upstream === null) return sendJson(res, 401, { error: 'unauthorized' });
    if (!upstream) return sendJson(res, 502, { error: 'brain unreachable' });
    if (url.pathname === '/ui/api/me' && upstream.ok) {
      // The app's navigation switches: the brain knows the scope, this server owns the runner proxy.
      const me = (await upstream.json()) as { unscoped?: boolean };
      return sendJson(res, 200, { ...me, runner: Boolean(cfg.runnerUrl) && me.unscoped === true });
    }
    await relay(upstream, res).catch((e: Error) => {
      if (!abort.signal.aborted) log.warn('relay failed', { error: e.message });
      if (!res.writableEnded) res.destroy();
    });
  }

  async function handleRunner(req: IncomingMessage, res: ServerResponse, url: URL, session: Session | undefined): Promise<void> {
    const method = req.method ?? 'GET';
    if (!cfg.runnerUrl) return sendJson(res, 404, { error: 'not found' });
    if (!session) {
      if (method === 'GET') {
        res.writeHead(302, { Location: '/ui' }); // sign in on the app, come back via its link
        return void res.end();
      }
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    // The runner triggers jobs and accepts credentials: an UNSCOPED session only (fail-closed).
    // Reads check it directly; writes go through the action gate, which checks the same thing.
    // Every runner action must be a POST (or other non-GET): GETs skip the CSRF part of the gate.
    if (isStateChanging(method)) {
      const gate = await authorizeAction(req, { origin: cfg.origin, session, need: 'unscoped', isUnscoped: () => isUnscoped(session) });
      if (!gate.ok) return sendJson(res, gate.status, { error: gate.error });
    } else {
      const unscoped = await isUnscoped(session);
      if (unscoped === undefined) return sendJson(res, 401, { error: 'unauthorized' });
      if (!unscoped) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        return void res.end(DENIED_HTML);
      }
    }
    const target = cfg.runnerUrl + url.pathname.slice('/ui/runner'.length) + url.search;
    const headers: Record<string, string> = {};
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    // The runner's credential endpoints refuse plain HTTP: pass the TLS front's word on, never invent it.
    if (req.headers['x-forwarded-proto']) headers['x-forwarded-proto'] = String(req.headers['x-forwarded-proto']);
    try {
      const upstream = await fetchImpl(target, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : await readBody(req),
      });
      res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'text/plain', 'X-Content-Type-Options': 'nosniff' });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (e) {
      log.warn('runner proxy failed', { error: (e as Error).message });
      sendJson(res, 502, { error: 'runner dashboard unreachable' });
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (method === 'GET' && path === '/ui/healthz') return sendJson(res, 200, { status: 'ok' });
    // Built assets are public (hashed bundle files, no data).
    if (method === 'GET' && path.startsWith('/ui/assets/')) return serveAsset(cfg.webDist, path.slice('/ui/assets/'.length), res);

    if (method === 'GET' && path === '/ui/callback') {
      const result = await oidc.handleCallback(url, req.headers.cookie).catch((e: Error) => {
        log.warn('ui login failed', { error: e.message });
        return null;
      });
      if (!result) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        return void res.end(DENIED_HTML);
      }
      const s = sessions.create({ clientId: result.clientId, ...result.tokens });
      res.writeHead(302, {
        Location: result.location,
        'Set-Cookie': [`${SESSION_COOKIE}=${s.id}; Max-Age=${Math.floor((s.endsAt - now()) / 1000)}; ${attrs}`, result.clearCookie],
      });
      return void res.end();
    }

    const session = sessions.get(readCookie(req.headers.cookie, SESSION_COOKIE));
    const raw = (req.url ?? '').split('?')[0]!;

    // Sign out: drop the server-side session (its tokens with it) and the cookie. A write like any other,
    // so behind the action gate; the page it lands on is public, or it would bounce straight back through the IdP.
    if (path === '/ui/logout') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      const gate = await authorizeAction(req, { origin: cfg.origin, session, need: 'any', isUnscoped: async () => undefined });
      if (!gate.ok) return sendJson(res, gate.status, { error: gate.error });
      if (session) sessions.delete(session.id);
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff', 'Set-Cookie': `${SESSION_COOKIE}=; Max-Age=0; ${attrs}` });
      return void res.end('{"ok":true}');
    }
    if (method === 'GET' && path === '/ui/signed-out') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return void res.end(SIGNED_OUT_HTML(cfg.lang));
    }

    if (path.startsWith('/ui/api/') || raw.startsWith('/ui/media/')) return handleBrainRoute(req, res, url, session);
    if (path === '/ui/runner' || path.startsWith('/ui/runner/')) return handleRunner(req, res, url, session);

    // Page routes: the app shell for /ui and every client-side route, behind the session.
    if (method === 'GET' && (path === '/ui' || path.startsWith('/ui/'))) {
      if (!session) {
        // ?client=<id> signs in as another configured client (which people may is the IdP's call).
        const { location, cookie } = await oidc.loginRedirect(path + url.search, url.searchParams.get('client'));
        res.writeHead(302, { Location: location, 'Set-Cookie': cookie });
        return void res.end();
      }
      const index = await readIndex(cfg.webDist);
      res.writeHead(index ? 200 : 503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...APP_HEADERS });
      // The app reads its language from <html lang> (i18n.ts): no inline script, the CSP forbids one. cfg.lang is an enum.
      return void res.end(index ? index.toString('utf8').replace(/<html lang="[a-z]+">/, `<html lang="${cfg.lang}">`) : WEB_NOT_BUILT_HTML);
    }
    return notFound(res);
  }

  return (req, res) => {
    const started = now();
    res.on('finish', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path === '/ui/healthz' || path.startsWith('/ui/assets/')) return; // probe/asset traffic would drown the log
      log.info('http request', { method: req.method, path, status: res.statusCode, ms: now() - started, ip: req.headers['x-forwarded-for'] ?? req.socket.remoteAddress });
    });
    handle(req, res).catch((err: Error) => {
      log.error('http handler error', { error: err.message });
      if (res.headersSent) res.destroy();
      else sendJson(res, err.message.startsWith('OIDC') ? 502 : 500, { error: err.message.startsWith('OIDC') ? 'identity provider unreachable' : 'internal error' });
    });
  };
}
