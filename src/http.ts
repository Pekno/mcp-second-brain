import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { JWTPayload } from 'jose';
import { parseScopeRoots, scopeContext, type ServerContext } from './brain/context.js';
import { createServer, SERVER_VERSION } from './mcp/server.js';
import { statusView } from './brain/status.js';
import { buildGraph, topicResources, agendaView, healthView, UI_HTML, UI_DENIED_HTML } from './web/ui.js';
import { createVerifier, MCP_ACCESS_SCOPE as ACCESS_SCOPE, type TokenVerifier } from './oauth.js';
import { createUiAuth, type UiAuth } from './web/uiauth.js';
import { APP_HEADERS, WEB_NOT_BUILT_HTML, defaultWebDist, readIndex, serveAsset } from './web/static.js';
import { log } from './brain/logging.js';
import { BrainError } from './brain/gates.js';
import { veillePage, veilleCounts, mediaTarget, readVaultMedia } from './brain/veille.js';
import { createMediaCache, sendMedia, type MediaCache } from './web/media.js';
import { join } from 'node:path';

/**
 * Streamable HTTP transport (M5 deploy path). Stateless + JSON: every POST /mcp gets a
 * fresh transport and a fresh McpServer, because a stateless transport is single-use
 * (it rejects a second request to avoid cross-client message-id collisions). The shared
 * `ctx` (SQLite store, adapters) is built once per process — only the cheap per-connection
 * `createServer(ctx)` runs per request.
 *
 * Access is gated by an OAuth 2.1 access token (OAUTH_ISSUER — see oauth.ts). The server is an
 * OAuth Resource Server: it serves protected-resource metadata at
 * /.well-known/oauth-protected-resource and challenges unauthenticated requests with
 * WWW-Authenticate, so Claude's custom-connector flow can discover the authorization server.
 * Token issuance / login / DCR live in that external AS, never here. Tokens are bound to this
 * resource by default (aud = OAUTH_RESOURCE; override OAUTH_AUDIENCE if your provider stamps a
 * different aud). Put the server behind a TLS reverse proxy regardless — never expose it raw.
 */

const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB guard on request bodies

/**
 * GRAPH/JOBS/PORTFOLIO tab group injected next to the brand for unscoped viewers when RUNNER_URL is
 * set — the runner's proxied pages render the same navbar (their own tab active), so the three
 * screens read as one app.
 */
const RUNNER_TABS_HTML =
  '<nav class="mono" style="display:flex;gap:2px;background:#0b1017;border:1px solid #1a232f;border-radius:10px;padding:3px;flex:none">' +
  '<span style="padding:7px 13px;border-radius:7px;font-weight:600;font-size:11px;letter-spacing:.1em;background:#0f2a2b;color:#5ee9d8;box-shadow:inset 0 0 0 1px rgba(94,233,216,.35)">GRAPH</span>' +
  '<a href="/ui/runner/" style="padding:7px 13px;border-radius:7px;font-weight:600;font-size:11px;letter-spacing:.1em;color:#7c8a9a;text-decoration:none">JOBS</a>' +
  '<a href="/ui/runner/portfolio" style="padding:7px 13px;border-radius:7px;font-weight:600;font-size:11px;letter-spacing:.1em;color:#7c8a9a;text-decoration:none">PORTFOLIO</a>' +
  '</nav>';

/** Resolved auth gate, assembled once at startup from config. */
interface HttpAuth {
  verifier?: TokenVerifier;
  /** RFC 9728 body served at /.well-known/oauth-protected-resource; set only in OAuth mode. */
  resourceMetadata?: { resource: string; authorization_servers: string[]; scopes_supported: string[] };
  /** URL advertised in the WWW-Authenticate challenge; set only in OAuth mode. */
  metadataUrl?: string;
  /** Browser sign-in for /ui, run as the first client-id audience; unset = bearer-only dashboard. */
  ui?: UiAuth;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

/** 401, carrying an RFC 9728 WWW-Authenticate challenge when OAuth is configured. */
function unauthorized(res: ServerResponse, auth: HttpAuth): void {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth.metadataUrl) {
    headers['WWW-Authenticate'] = `Bearer resource_metadata="${auth.metadataUrl}"`;
  }
  res.writeHead(401, headers);
  res.end(JSON.stringify({ error: 'unauthorized' }));
}

/** Response tagged with who the caller is, so the access log can name them. Never holds the token. */
type TaggedResponse = ServerResponse & { caller?: string; rpc?: string; scope?: string };

/** Topic scope as logged: `all` = unscoped, `none` = empty view, else the roots. */
function scopeLabel(roots: string[] | undefined): string {
  return roots === undefined ? 'all' : roots.join(',') || 'none';
}

/**
 * The token claims if the request carries a valid OAuth access token, else null. Tags `res` with
 * the caller identity (`sub@client`) for the access log — every bearer path goes through here.
 */
async function verifyBearer(
  auth: HttpAuth,
  authHeader: string | undefined,
  res: TaggedResponse,
): Promise<JWTPayload | null> {
  const prefix = 'Bearer ';
  if (!authHeader || !authHeader.startsWith(prefix)) return null;
  const token = authHeader.slice(prefix.length);
  const payload = auth.verifier ? await auth.verifier.verify(token) : null;
  if (payload) res.caller = `${payload.sub ?? '?'}@${payload.azp ?? payload['client_id'] ?? '?'}`;
  return payload;
}

/**
 * Managed-connection scope for a verified token. A `topic_scope` claim wins: absent = fall through,
 * a string is parsed as scope roots, any other shape is fail-safe — an empty view, never full
 * access. Otherwise the token's own OAuth `scope` decides, and it decides everything: bare
 * `mcp:access` is the global grant (unscoped), each `mcp:access:<root>` grants that topic subtree
 * (several union), and a token carrying NEITHER gets an empty view — no scope, no access. WHICH
 * client may hold which scope is the IdP's call (Pocket ID: permissions on the Brain MCP API
 * resource, granted per client), never a map in this server's env.
 */
function tokenScopeRoots(payload: JWTPayload): string[] | undefined {
  const claim = payload['topic_scope'];
  if (claim !== undefined) {
    return typeof claim === 'string' ? parseScopeRoots(claim) : [];
  }
  const scope = payload['scope'];
  const values = typeof scope === 'string' ? scope.split(/\s+/) : [];
  if (values.includes(ACCESS_SCOPE)) return undefined;
  return [
    ...new Set(
      values
        .filter((s) => s.startsWith(`${ACCESS_SCOPE}:`))
        .map((s) => s.slice(ACCESS_SCOPE.length + 1))
        .filter(Boolean),
    ),
  ];
}

/**
 * Effective UI scope: the roots granted at login/by the token, optionally narrowed by `?scope=`.
 * A requested root survives only if it sits at-or-under a granted root — the param can never
 * widen the view. Granted-but-no-param = the grant; unscoped grant = the param verbatim.
 */
function narrowScope(granted: string[] | undefined, param: string | null): string[] | undefined {
  const requested = param === null ? undefined : parseScopeRoots(param);
  if (granted === undefined) return requested;
  if (requested === undefined) return granted;
  return requested.filter((r) => granted.some((g) => r === g || r.startsWith(`${g}/`)));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const STARTED_AT = new Date().toISOString();

async function handle(
  ctx: ServerContext,
  auth: HttpAuth,
  webDist: string,
  mediaCache: MediaCache,
  req: IncomingMessage,
  res: TaggedResponse,
): Promise<void> {
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  // Unauthenticated liveness probe for Portainer / reverse-proxy health checks.
  if (method === 'GET' && path === '/health') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  // OAuth Resource Server metadata (RFC 9728) — public by design; 404 when OAuth isn't configured.
  if (method === 'GET' && path === '/.well-known/oauth-protected-resource') {
    if (!auth.resourceMetadata) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    sendJson(res, 200, auth.resourceMetadata);
    return;
  }

  // brain-runner ops dashboard, proxied under the SAME sign-in as /ui — but ONLY for an
  // UNSCOPED (full) session: it triggers jobs and accepts credentials, so a managed session
  // must never reach it (fail-closed: no session, a scoped one, or no RUNNER_URL = no proxy).
  // Session-only by design — this is a browser surface; bearer tokens have no business here.
  if (path === '/ui/runner' || path.startsWith('/ui/runner/')) {
    if (!ctx.config.RUNNER_URL) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const session = auth.ui?.session(req.headers.cookie);
    if (!session) {
      if (method === 'GET' && auth.ui) {
        res.writeHead(302, { Location: '/ui' }); // sign in on the graph, come back via its link
        res.end();
      } else {
        unauthorized(res, auth);
      }
      return;
    }
    res.caller = 'ui-session';
    if (session.roots !== undefined) {
      if (method === 'GET') {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(UI_DENIED_HTML);
      } else {
        sendJson(res, 403, { error: 'forbidden' });
      }
      return;
    }
    if (path === '/ui/runner') {
      res.writeHead(302, { Location: '/ui/runner/' }); // trailing slash so the page's relative URLs resolve
      res.end();
      return;
    }
    const target = ctx.config.RUNNER_URL.replace(/\/+$/, '') + path.slice('/ui/runner'.length) + url.search;
    const headers: Record<string, string> = { 'x-brain-graph-url': '/ui' };
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    if (req.headers['x-forwarded-proto']) headers['x-forwarded-proto'] = String(req.headers['x-forwarded-proto']);
    try {
      const upstream = await fetch(target, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : await readBody(req),
      });
      res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'text/plain' });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (e) {
      log.warn('runner proxy failed', { error: (e as Error).message });
      sendJson(res, 502, { error: 'runner dashboard unreachable' });
    }
    return;
  }

  // Read-only web dashboard — always on in http mode (this handler only runs under http transport).
  // MCP access = UI access: browsers sign in through the same OIDC provider AS THE SAME CLIENT
  // /mcp trusts (auth.ui, built from OAUTH_AUDIENCE): no session = redirect to the IdP, and the
  // topic scope sealed into the session drives the view. With no client-id audience, the
  // dashboard's data endpoints accept only a bearer token.
  if (method === 'GET' && path.startsWith('/ui')) {
    // Built assets are public (hashed bundle files, no data): no session needed.
    if (path.startsWith('/ui/assets/')) {
      await serveAsset(webDist, path.slice('/ui/assets/'.length), res);
      return;
    }
    // Vault media (reel stills + videos): signed-in session ONLY (a browser <img>/<video> surface,
    // no bearer), scope from the session. Parsed from the RAW url so `..` reaches guardPath instead
    // of being collapsed by URL parsing. Only .jpg/.mp4 ever leave (mediaTarget), cached on disk so
    // byte ranges work although the vault plugin ignores Range.
    const rawPath = (req.url ?? '').split('?')[0]!;
    if (rawPath.startsWith('/ui/media/')) {
      const session = auth.ui?.session(req.headers.cookie);
      if (!session) {
        unauthorized(res, auth);
        return;
      }
      res.caller = 'ui-session';
      res.scope = scopeLabel(session.roots);
      let vaultPath: string;
      try {
        vaultPath = decodeURIComponent(rawPath.slice('/ui/media/'.length));
      } catch {
        sendJson(res, 400, { error: 'bad_request' });
        return;
      }
      try {
        const mctx = scopeContext(ctx, session.roots);
        const target = mediaTarget(mctx, vaultPath);
        const cached = await mediaCache.ensure(target.path, () => readVaultMedia(mctx, target.path));
        sendMedia(res, cached.file, cached.size, target.type, req.headers.range);
      } catch (e) {
        const code = e instanceof BrainError ? e.code : 'upstream_error'; // not a refusal: the vault failed
        if (!(e instanceof BrainError)) log.warn('media fetch failed', { error: (e as Error).message });
        if (res.headersSent) res.end();
        else sendJson(res, !(e instanceof BrainError) ? 502 : code === 'not_found' ? 404 : code === 'adapter_unavailable' ? 503 : 400, { error: code });
      }
      return;
    }
    // Page routes: the new app (every client-side route under /ui/) and the old inlined page.
    const classic = path === '/ui/classic' || path === '/ui/classic/';
    const spa =
      path === '/ui' ||
      (path.startsWith('/ui/') &&
        !path.startsWith('/ui/api/') &&
        !path.startsWith('/ui/runner') &&
        path !== '/ui/callback' &&
        !classic);
    if (classic || spa) {
      const session = auth.ui?.session(req.headers.cookie);
      const payload = session ? null : await verifyBearer(auth, req.headers.authorization, res);
      if (session) res.caller = 'ui-session';
      if (!session && !payload) {
        if (auth.ui) {
          // ?client=<id> signs in as another configured audience client (see buildAuth).
          const { location, cookie } = await auth.ui.loginRedirect(path + url.search, url.searchParams.get('client'));
          res.writeHead(302, { Location: location, 'Set-Cookie': cookie });
          res.end();
          return;
        }
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(UI_DENIED_HTML);
        return;
      }
      if (spa) {
        const index = await readIndex(webDist);
        res.writeHead(index ? 200 : 503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...APP_HEADERS });
        res.end(index ?? WEB_NOT_BUILT_HTML);
        return;
      }
      // The jobs link renders only when the viewer could actually open /ui/runner: unscoped view.
      const unscoped = session ? session.roots === undefined : tokenScopeRoots(payload!) === undefined;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(ctx.config.RUNNER_URL && unscoped ? UI_HTML.replace('<!--NAV_TABS-->', RUNNER_TABS_HTML) : UI_HTML);
      return;
    }
    if (path === '/ui/callback' && auth.ui) {
      const result = await auth.ui.handleCallback(url, req.headers.cookie);
      if (!result) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(UI_DENIED_HTML);
        return;
      }
      res.writeHead(302, { Location: result.location, 'Set-Cookie': result.cookies });
      res.end();
      return;
    }
    if (path.startsWith('/ui/api/')) {
      // A signed-in session or a bearer token; the scope it granted bounds the view.
      let granted: string[] | undefined;
      const session = auth.ui?.session(req.headers.cookie);
      if (session) {
        granted = session.roots;
        res.caller = 'ui-session';
      } else {
        const payload = await verifyBearer(auth, req.headers.authorization, res);
        if (!payload) {
          unauthorized(res, auth);
          return;
        }
        granted = tokenScopeRoots(payload);
      }
      // Optional ?scope= narrows the dashboard within the granted scope (never widens it).
      const effective = narrowScope(granted, url.searchParams.get('scope'));
      res.scope = scopeLabel(effective);
      const uiCtx = scopeContext(ctx, effective);
      if (path === '/ui/api/me') {
        // What the app needs to decide its navigation. The runner proxy is session-only and
        // unscoped-only, so the link shows exactly when it would open.
        sendJson(res, 200, {
          unscoped: effective === undefined,
          runner: Boolean(ctx.config.RUNNER_URL) && Boolean(session) && effective === undefined,
          scope: effective ?? null,
        });
        return;
      }
      if (path === '/ui/api/veille') {
        sendJson(
          res,
          200,
          await veillePage(uiCtx, {
            cursor: url.searchParams.get('cursor') ?? undefined,
            category: url.searchParams.get('category') ?? undefined,
            limit: Number(url.searchParams.get('limit')) || undefined,
          }),
        );
        return;
      }
      if (path === '/ui/api/veille/counts') {
        sendJson(res, 200, await veilleCounts(uiCtx));
        return;
      }
      if (path === '/ui/api/graph') {
        sendJson(res, 200, buildGraph(uiCtx));
        return;
      }
      if (path === '/ui/api/agenda') {
        sendJson(res, 200, await agendaView(uiCtx));
        return;
      }
      if (path === '/ui/api/health') {
        // The lint walks the WHOLE vault, so its samples would leak out-of-scope paths: unscoped only.
        if (effective !== undefined) {
          sendJson(res, 403, { error: 'health is available to unscoped sessions only' });
          return;
        }
        try {
          sendJson(res, 200, await healthView(uiCtx));
        } catch (e) {
          sendJson(res, 503, { error: (e as Error).message });
        }
        return;
      }
      if (path === '/ui/api/status') {
        // Names every adapter, client and job: unscoped sessions only.
        if (effective !== undefined) {
          sendJson(res, 403, { error: 'status is available to unscoped sessions only' });
          return;
        }
        sendJson(res, 200, await statusView(uiCtx, { version: SERVER_VERSION, startedAt: STARTED_AT }));
        return;
      }
      const prefix = '/ui/api/topic/';
      if (path.startsWith(prefix)) {
        sendJson(res, 200, await topicResources(uiCtx, decodeURIComponent(path.slice(prefix.length))));
        return;
      }
    }
    sendJson(res, 404, { error: 'not found' });
    return;
  }

  if (path !== '/mcp') {
    sendJson(res, 404, { error: 'not found' });
    return;
  }

  // Stateless JSON mode has no sessions or server-initiated SSE, so only POST is meaningful.
  // NB: non-POST must be 405 (not 401) — Streamable-HTTP clients probe with GET to detect SSE.
  if (method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  const payload = await verifyBearer(auth, req.headers.authorization, res);
  if (!payload) {
    unauthorized(res, auth);
    return;
  }

  let body: unknown;
  try {
    const raw = await readBody(req);
    body = raw.length > 0 ? JSON.parse(raw) : undefined;
  } catch {
    sendJson(res, 400, { error: 'invalid JSON body' });
    return;
  }

  // Fresh transport + server per request (stateless transports are single-use).
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  // A token carrying an `mcp:access:<root>` scope (or a `topic_scope` claim) gets a managed view —
  // scoped store, registry, instructions, tools — rebuilt per request since the server is too.
  res.rpc = (body as { method?: string } | undefined)?.method;
  const roots = tokenScopeRoots(payload);
  res.scope = scopeLabel(roots);
  const server = createServer(scopeContext({ ...ctx, caller: res.caller }, roots));
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/** Build the auth gate from config: an OAuth Resource Server, plus optional /ui browser sign-in. */
function buildAuth(ctx: ServerContext): HttpAuth {
  const { config } = ctx;
  const auth: HttpAuth = {};
  if (config.OAUTH_ISSUER && config.OAUTH_RESOURCE) {
    auth.verifier = createVerifier({
      issuer: config.OAUTH_ISSUER,
      jwksUri: config.OAUTH_JWKS_URI,
      // Bind tokens to THIS resource by default (RFC 8707): a token minted for a different client/app
      // at the same issuer no longer verifies here. Override OAUTH_AUDIENCE if your provider stamps a
      // different `aud` (e.g. the client id) than the resource URL — comma-separate to accept several
      // (e.g. one Pocket ID client_id per MCP host: Claude + ChatGPT each get their own).
      audience: (config.OAUTH_AUDIENCE ?? config.OAUTH_RESOURCE)
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean),
    });
    auth.resourceMetadata = {
      resource: config.OAUTH_RESOURCE,
      authorization_servers: [config.OAUTH_ISSUER],
      // Advertised so MCP clients that send no scope unless told (Claude Code) request these —
      // an IdP given an EMPTY scope may stall its consent step (Pocket ID does). ACCESS_SCOPE is
      // in the list because a client that never REQUESTS it gets a token without it, hence an
      // empty view: IdPs grant requested ∩ allowed. A client the IdP hasn't been given that scope
      // for fails the authorize outright — visible, unlike silently seeing nothing.
      scopes_supported: ['openid', 'profile', 'email', ACCESS_SCOPE],
    };
    auth.metadataUrl = `${new URL(config.OAUTH_RESOURCE).origin}/.well-known/oauth-protected-resource`;
    // MCP access = UI access: the browser flow runs as an IdP client /mcp trusts — any
    // client-id-looking OAUTH_AUDIENCE entry (the unset default is the OAUTH_RESOURCE URL,
    // which can't start an authorize flow → the dashboard stays bearer-only). The first is the
    // default; /ui?client=<id> signs in as another (e.g. a scoped client on a work machine —
    // which people may use which client is enforced at the IdP). Add <origin>/ui/callback as a
    // callback URL on each such client at the IdP.
    const uiClientIds = (config.OAUTH_AUDIENCE ?? '')
      .split(',')
      .map((a) => a.trim())
      .filter((a) => a && !a.includes('://'));
    if (uiClientIds.length > 0) {
      auth.ui = createUiAuth({
        issuer: config.OAUTH_ISSUER,
        clientIds: uiClientIds,
        redirectUri: `${new URL(config.OAUTH_RESOURCE).origin}/ui/callback`,
        resource: config.OAUTH_RESOURCE,
        // Same scope derivation as a /mcp bearer (the login's granted scopes are merged in by
        // uiauth) — the session sees exactly what this client's /mcp connection sees.
        scopeOf: tokenScopeRoots,
      });
    }
  }
  if (!auth.verifier) {
    // Defensive: loadConfig already enforces OAUTH_ISSUER for MCP_TRANSPORT=http.
    throw new Error('http transport requires OAUTH_ISSUER + OAUTH_RESOURCE');
  }
  return auth;
}

/** Start the HTTP transport listener. Resolves once bound (the underlying server keeps the process alive). */
export function startHttpServer(ctx: ServerContext, opts: { webDist?: string; media?: Partial<Parameters<typeof createMediaCache>[0]> } = {}): Promise<http.Server> {
  const auth = buildAuth(ctx);
  const webDist = opts.webDist ?? defaultWebDist();
  const mediaCache = createMediaCache({
    dir: join(ctx.config.DATA_DIR, 'media-cache'),
    ...opts.media,
  });
  void readIndex(webDist).then((index) => {
    if (!index) log.error('web app not built: /ui will answer 503 (run npm run build in web/)', { webDist });
  });

  const httpServer = http.createServer((req, res: TaggedResponse) => {
    const started = Date.now();
    res.on('finish', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path === '/health') return; // ponytail: probe traffic would drown the log
      log.info('http request', {
        method: req.method,
        path,
        rpc: res.rpc,
        scope: res.scope,
        status: res.statusCode,
        ms: Date.now() - started,
        caller: res.caller,
        ip: req.headers['x-forwarded-for'] ?? req.socket.remoteAddress,
        ua: req.headers['user-agent'],
      });
    });
    handle(ctx, auth, webDist, mediaCache, req, res).catch((err) => {
      log.error('http handler error', { error: (err as Error).message });
      if (res.headersSent) res.end();
      else sendJson(res, 500, { error: 'internal error' });
    });
  });

  return new Promise((resolve) => {
    httpServer.listen(ctx.config.MCP_HTTP_PORT, () => {
      const addr = httpServer.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : ctx.config.MCP_HTTP_PORT;
      log.info('second-brain-mcp listening on http', { port, oauth: Boolean(auth.verifier) });
      resolve(httpServer);
    });
  });
}
