import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { ServerContext } from './context.js';
import { createServer } from './server.js';
import { buildGraph, topicResources, agendaView, UI_HTML, UI_DENIED_HTML } from './ui.js';
import { createVerifier, type TokenVerifier } from './oauth.js';
import { createUiGate, type UiGate } from './ipallow.js';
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
  resourceMetadata?: { resource: string; authorization_servers: string[] };
  /** URL advertised in the WWW-Authenticate challenge; set only in OAuth mode. */
  metadataUrl?: string;
  /** Optional IP allowlist that grants tokenless access to the /ui dashboard. */
  uiGate?: UiGate;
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

/** True if the request carries a valid OAuth access token. */
async function authOk(auth: HttpAuth, authHeader: string | undefined): Promise<boolean> {
  const prefix = 'Bearer ';
  if (!authHeader || !authHeader.startsWith(prefix)) return false;
  const token = authHeader.slice(prefix.length);
  return auth.verifier ? auth.verifier.verify(token) : false;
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
  const path = (req.url ?? '/').split('?')[0] ?? '/';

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
  // The shell and the /ui/api/* data endpoints share the same gate as /mcp, so a blocked visitor
  // gets the "not allowed" page (403) instead of the dashboard shell that would only 401 on its
  // first data fetch.
  if (method === 'GET' && path.startsWith('/ui')) {
    if (path === '/ui' || path === '/ui/') {
      if (!auth.uiGate?.allows(req) && !(await authOk(auth, req.headers.authorization))) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(UI_DENIED_HTML);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(UI_HTML);
      return;
    }
    if (path.startsWith('/ui/api/')) {
      // Allowlisted networks get in tokenless; everyone else still needs a token/OAuth.
      if (!auth.uiGate?.allows(req) && !(await authOk(auth, req.headers.authorization))) {
        unauthorized(res, auth);
        return;
      }
      if (path === '/ui/api/graph') {
        sendJson(res, 200, buildGraph(ctx));
        return;
      }
      if (path === '/ui/api/agenda') {
        sendJson(res, 200, await agendaView(ctx));
        return;
      }
      const prefix = '/ui/api/topic/';
      if (path.startsWith(prefix)) {
        sendJson(res, 200, await topicResources(ctx, decodeURIComponent(path.slice(prefix.length))));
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

  if (!(await authOk(auth, req.headers.authorization))) {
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
  const server = createServer(ctx);
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/** Build the auth gate from config: an OAuth Resource Server, plus an optional /ui IP allowlist. */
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
    };
    auth.metadataUrl = `${new URL(config.OAUTH_RESOURCE).origin}/.well-known/oauth-protected-resource`;
  }
  if (config.UI_ALLOW_CIDR) {
    auth.uiGate = createUiGate(config.UI_ALLOW_CIDR, config.TRUST_PROXY);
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
