import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { JWTPayload } from 'jose';
import { parseScopeRoots, scopeContext, type ServerContext } from './context.js';
import { createServer } from './server.js';
import { buildGraph, topicResources, agendaView, UI_HTML, UI_DENIED_HTML } from './ui.js';
import { createVerifier, type TokenVerifier } from './oauth.js';
import { parseScopeByAudience } from './config.js';
import { createUiAuth, type UiAuth } from './uiauth.js';
import { log } from './logging.js';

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

/** Resolved auth gate, assembled once at startup from config. */
interface HttpAuth {
  verifier?: TokenVerifier;
  /** RFC 9728 body served at /.well-known/oauth-protected-resource; set only in OAuth mode. */
  resourceMetadata?: { resource: string; authorization_servers: string[]; scopes_supported: string[] };
  /** URL advertised in the WWW-Authenticate challenge; set only in OAuth mode. */
  metadataUrl?: string;
  /** Browser sign-in for /ui, run as the first client-id audience; unset = bearer-only dashboard. */
  ui?: UiAuth;
  /** Optional audience → topic-scope map (TOPIC_SCOPE_BY_AUDIENCE) for claimless IdPs. */
  scopeByAud?: Record<string, string>;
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

/** The token claims if the request carries a valid OAuth access token, else null. */
async function verifyBearer(auth: HttpAuth, authHeader: string | undefined): Promise<JWTPayload | null> {
  const prefix = 'Bearer ';
  if (!authHeader || !authHeader.startsWith(prefix)) return null;
  const token = authHeader.slice(prefix.length);
  return auth.verifier ? auth.verifier.verify(token) : null;
}

/**
 * Managed-connection scope for a verified token. A `topic_scope` claim wins: absent = fall through,
 * a string is parsed as scope roots, any other shape is fail-safe — an empty view, never full
 * access. Without the claim, TOPIC_SCOPE_BY_AUDIENCE maps the token's `aud` (client id) to a scope
 * — the path for IdPs whose access tokens can't carry custom claims (e.g. Pocket ID). Several
 * matching audiences union their roots. No claim and no mapped audience = unscoped.
 */
function tokenScopeRoots(payload: JWTPayload, scopeByAud: Record<string, string> | undefined): string[] | undefined {
  const claim = payload['topic_scope'];
  if (claim !== undefined) {
    return typeof claim === 'string' ? parseScopeRoots(claim) : [];
  }
  if (!scopeByAud) return undefined;
  const auds = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
  const mapped = auds.filter((a) => a in scopeByAud);
  if (mapped.length === 0) return undefined;
  return [...new Set(mapped.flatMap((a) => parseScopeRoots(scopeByAud[a]!) ?? []))];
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

async function handle(
  ctx: ServerContext,
  auth: HttpAuth,
  req: IncomingMessage,
  res: ServerResponse,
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

  // Read-only web dashboard — always on in http mode (this handler only runs under http transport).
  // MCP access = UI access: browsers sign in through the same OIDC provider AS THE SAME CLIENT
  // /mcp trusts (auth.ui, built from OAUTH_AUDIENCE): no session = redirect to the IdP, and the
  // topic scope sealed into the session drives the view. With no client-id audience, the
  // dashboard's data endpoints accept only a bearer token.
  if (method === 'GET' && path.startsWith('/ui')) {
    if (path === '/ui' || path === '/ui/') {
      const authed = auth.ui?.session(req.headers.cookie) ?? (await verifyBearer(auth, req.headers.authorization));
      if (!authed) {
        if (auth.ui) {
          // ?client=<id> signs in as another configured audience client (see buildAuth).
          const { location, cookie } = await auth.ui.loginRedirect(url.search, url.searchParams.get('client'));
          res.writeHead(302, { Location: location, 'Set-Cookie': cookie });
          res.end();
          return;
        }
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(UI_DENIED_HTML);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(UI_HTML);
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
      } else {
        const payload = await verifyBearer(auth, req.headers.authorization);
        if (!payload) {
          unauthorized(res, auth);
          return;
        }
        granted = tokenScopeRoots(payload, auth.scopeByAud);
      }
      // Optional ?scope= narrows the dashboard within the granted scope (never widens it).
      const uiCtx = scopeContext(ctx, narrowScope(granted, url.searchParams.get('scope')));
      if (path === '/ui/api/graph') {
        sendJson(res, 200, buildGraph(uiCtx));
        return;
      }
      if (path === '/ui/api/agenda') {
        sendJson(res, 200, await agendaView(uiCtx));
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

  const payload = await verifyBearer(auth, req.headers.authorization);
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
  // A token carrying a `topic_scope` claim (or a mapped audience) gets a managed view — scoped
  // store, registry, instructions, tools — rebuilt per request since the server is per-request anyway.
  const server = createServer(scopeContext(ctx, tokenScopeRoots(payload, auth.scopeByAud)));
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
  auth.scopeByAud = parseScopeByAudience(config.TOPIC_SCOPE_BY_AUDIENCE);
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
      // an IdP given an EMPTY scope may stall its consent step (Pocket ID does).
      scopes_supported: ['openid', 'profile', 'email'],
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
        // Same scope derivation as a /mcp bearer: topic_scope claim, else the audience map —
        // the session sees exactly what this client's /mcp connection sees.
        scopeOf: (payload) => tokenScopeRoots(payload, auth.scopeByAud),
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
export function startHttpServer(ctx: ServerContext): Promise<http.Server> {
  const auth = buildAuth(ctx);

  const httpServer = http.createServer((req, res) => {
    handle(ctx, auth, req, res).catch((err) => {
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
