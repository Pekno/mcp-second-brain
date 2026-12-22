import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { JWTPayload } from 'jose';
import { parseScopeRoots, scopeContext, type ServerContext } from './brain/context.js';
import { createServer, SERVER_VERSION } from './mcp/server.js';
import { statusView } from './brain/status.js';
import { buildGraph, topicResources, agendaView, healthView } from './web/ui.js';
import { createVerifier, MCP_ACCESS_SCOPE as ACCESS_SCOPE, type TokenVerifier } from './oauth.js';
import { log } from './brain/logging.js';
import { BrainError } from './brain/gates.js';
import { SecurityError } from './brain/security.js';
import { veillePage, veilleCounts, veilleTrash, trashVeilleNote, restoreVeilleNote, mediaTarget, readVaultMedia } from './brain/veille.js';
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
// A validator builds one issue per bad array item, and two million items fit in one body (660 MB of
// heap for a single request, measured), so the items of a request are counted before it is validated.
const MAX_ARRAY_ITEMS = 10_000;

/** Whether a parsed JSON body holds more array items, across every depth, than a tool call ever needs. */
export function tooManyArrayItems(body: unknown): boolean {
  let items = 0;
  const stack = [body]; // a loop, not recursion: a body can nest deeper than the call stack
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value !== 'object' || value === null) continue;
    if (Array.isArray(value) && (items += value.length) > MAX_ARRAY_ITEMS) return true;
    for (const child of Object.values(value)) stack.push(child); // no spread: an object can hold more keys than a call takes arguments
  }
  return false;
}

/** Resolved auth gate, assembled once at startup from config. */
interface HttpAuth {
  verifier?: TokenVerifier;
  /** RFC 9728 body served at /.well-known/oauth-protected-resource; set only in OAuth mode. */
  resourceMetadata?: { resource: string; authorization_servers: string[]; scopes_supported: string[] };
  /** URL advertised in the WWW-Authenticate challenge; set only in OAuth mode. */
  metadataUrl?: string;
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
 * Managed-connection scope for a verified token. The token's own OAuth `scope` decides the grant,
 * and it decides everything: bare `mcp:access` is the global grant (unscoped), each
 * `mcp:access:<root>` grants that topic subtree (several union), and a token carrying NEITHER gets
 * an empty view — no scope, no access (so an ID token, which has no `scope`, reaches nothing). A
 * `topic_scope` claim only NARROWS that grant, never grants by itself: a string keeps the roots
 * at-or-under a granted one, any other shape is fail-safe — an empty view. WHICH client may hold
 * which scope is the IdP's call (Pocket ID: permissions on the Brain MCP API resource, granted per
 * client), never a map in this server's env.
 */
function tokenScopeRoots(payload: JWTPayload): string[] | undefined {
  const scope = payload['scope'];
  const values = typeof scope === 'string' ? scope.split(/\s+/) : [];
  const granted = values.includes(ACCESS_SCOPE)
    ? undefined
    : [
        ...new Set(
          values
            .filter((s) => s.startsWith(`${ACCESS_SCOPE}:`))
            .map((s) => s.slice(ACCESS_SCOPE.length + 1))
            .filter(Boolean),
        ),
      ];
  const claim = payload['topic_scope'];
  if (claim === undefined) return granted;
  return typeof claim === 'string' ? narrowScope(granted, claim) : [];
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

  // Browser-facing data API: /ui/api/* and /ui/media/*. Bearer-only: the web container (web/) runs
  // the browser sign-in and calls these with the user's access token, so the topic scope below is
  // derived from the token exactly like /mcp's. No cookie, no page, no redirect lives here.
  // The ONLY write routes of the browser API: move a reel to / back from the veille trash. Same bearer
  // and scope derivation as the GET views; the core applies guardPath + confirm (the web container's
  // action gate sits in front, this is the brain's own check).
  if (method === 'POST' && (path === '/ui/api/veille/trash' || path === '/ui/api/veille/restore')) {
    const payload = await verifyBearer(auth, req.headers.authorization, res);
    if (!payload) {
      unauthorized(res, auth);
      return;
    }
    const effective = narrowScope(tokenScopeRoots(payload), url.searchParams.get('scope'));
    res.scope = scopeLabel(effective);
    if (effective !== undefined) {
      sendJson(res, 403, { error: 'forbidden' }); // the web container already refuses managed sessions; fail closed here too
      return;
    }
    let args: { path?: unknown; confirm?: unknown };
    try {
      args = JSON.parse((await readBody(req)) || '{}') as typeof args;
    } catch {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }
    if (typeof args.path !== 'string') {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }
    try {
      const op = path.endsWith('/trash') ? trashVeilleNote : restoreVeilleNote;
      const r = await op(scopeContext(ctx, effective), { path: args.path, confirm: args.confirm === true });
      log.info('veille note moved', { op: path.slice('/ui/api/veille/'.length), from: r.from, to: r.to });
      sendJson(res, 200, r);
    } catch (e) {
      if (e instanceof BrainError || e instanceof SecurityError) sendJson(res, e.code === 'adapter_unavailable' ? 503 : 400, { error: e.code, message: e.message });
      else if (/not found/i.test((e as Error).message)) sendJson(res, 404, { error: 'not_found' });
      else {
        log.warn('veille move failed', { error: (e as Error).message });
        sendJson(res, 502, { error: 'upstream_error' });
      }
    }
    return;
  }

  if (method === 'GET' && path.startsWith('/ui')) {
    // Vault media (reel stills + videos). Parsed from the RAW url so `..` reaches guardPath instead
    // of being collapsed by URL parsing. Only .jpg/.mp4 ever leave (mediaTarget), cached on disk so
    // byte ranges work although the vault plugin ignores Range.
    const rawPath = (req.url ?? '').split('?')[0]!;
    if (rawPath.startsWith('/ui/media/')) {
      const payload = await verifyBearer(auth, req.headers.authorization, res);
      if (!payload) {
        unauthorized(res, auth);
        return;
      }
      const roots = tokenScopeRoots(payload);
      res.scope = scopeLabel(roots);
      let vaultPath: string;
      try {
        vaultPath = decodeURIComponent(rawPath.slice('/ui/media/'.length));
      } catch {
        sendJson(res, 400, { error: 'bad_request' });
        return;
      }
      try {
        const mctx = scopeContext(ctx, roots);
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
    if (path.startsWith('/ui/api/')) {
      // A bearer token; the scope it carries bounds the view.
      const payload = await verifyBearer(auth, req.headers.authorization, res);
      if (!payload) {
        unauthorized(res, auth);
        return;
      }
      const granted = tokenScopeRoots(payload);
      // Optional ?scope= narrows the dashboard within the granted scope (never widens it).
      const effective = narrowScope(granted, url.searchParams.get('scope'));
      res.scope = scopeLabel(effective);
      const uiCtx = scopeContext(ctx, effective);
      if (path === '/ui/api/me') {
        // The web container adds `runner` (it owns the runner proxy) before the app sees this.
        sendJson(res, 200, { unscoped: effective === undefined, scope: effective ?? null });
        return;
      }
      if (path === '/ui/api/veille') {
        sendJson(
          res,
          200,
          await veillePage(uiCtx, {
            cursor: url.searchParams.get('cursor') ?? undefined,
            category: url.searchParams.get('category') ?? undefined,
            origin: url.searchParams.get('origin') ?? undefined,
            limit: Number(url.searchParams.get('limit')) || undefined,
          }),
        );
        return;
      }
      if (path === '/ui/api/veille/trash') {
        sendJson(res, 200, await veilleTrash(uiCtx));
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
  if (tooManyArrayItems(body)) {
    sendJson(res, 413, { error: 'too many array items in the request' });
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

/** Build the auth gate from config: an OAuth Resource Server (the browser sign-in lives in the web container). */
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
      allowedSubjects: config.OAUTH_ALLOWED_SUBS?.split(',')
        .map((s) => s.trim())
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
  }
  if (!auth.verifier) {
    // Defensive: loadConfig already enforces OAUTH_ISSUER for MCP_TRANSPORT=http.
    throw new Error('http transport requires OAUTH_ISSUER + OAUTH_RESOURCE');
  }
  return auth;
}

/** Start the HTTP transport listener. Resolves once bound (the underlying server keeps the process alive). */
export function startHttpServer(ctx: ServerContext, opts: { media?: Partial<Parameters<typeof createMediaCache>[0]> } = {}): Promise<http.Server> {
  const auth = buildAuth(ctx);
  const mediaCache = createMediaCache({
    dir: join(ctx.config.DATA_DIR, 'media-cache'),
    ...opts.media,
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
    handle(ctx, auth, mediaCache, req, res).catch((err) => {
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
