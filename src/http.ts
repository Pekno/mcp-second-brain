import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { ServerContext } from './context.js';
import { createServer } from './server.js';
import { buildGraph, topicResources, UI_HTML } from './ui.js';
import { log } from './logging.js';

/**
 * Streamable HTTP transport (M5 deploy path). Stateless + JSON: every POST /mcp gets a
 * fresh transport and a fresh McpServer, because a stateless transport is single-use
 * (it rejects a second request to avoid cross-client message-id collisions). The shared
 * `ctx` (SQLite store, adapters) is built once per process — only the cheap per-connection
 * `createServer(ctx)` runs per request. Access is gated by a bearer token; put the server
 * behind Tailscale or an authenticated proxy regardless — never expose it raw.
 */

const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB guard on request bodies

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

/** Constant-time bearer check. Length mismatch short-circuits (timingSafeEqual needs equal lengths). */
function bearerOk(authHeader: string | undefined, token: string): boolean {
  const prefix = 'Bearer ';
  if (!authHeader || !authHeader.startsWith(prefix)) return false;
  const provided = Buffer.from(authHeader.slice(prefix.length));
  const expected = Buffer.from(token);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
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
  token: string,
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

  // Read-only web dashboard — always on in http mode (this handler only runs under http transport).
  // The static shell carries no data and is unauthenticated; the /ui/api/* data endpoints share the
  // same bearer gate as /mcp.
  if (method === 'GET' && path.startsWith('/ui')) {
    if (path === '/ui' || path === '/ui/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(UI_HTML);
      return;
    }
    if (path.startsWith('/ui/api/')) {
      if (!bearerOk(req.headers.authorization, token)) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      if (path === '/ui/api/graph') {
        sendJson(res, 200, buildGraph(ctx));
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
  if (method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  if (!bearerOk(req.headers.authorization, token)) {
    sendJson(res, 401, { error: 'unauthorized' });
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

/** Start the HTTP transport listener. Resolves once bound (the underlying server keeps the process alive). */
export function startHttpServer(ctx: ServerContext): Promise<http.Server> {
  const token = ctx.config.MCP_HTTP_TOKEN;
  if (!token) {
    // Defensive: loadConfig already enforces this for MCP_TRANSPORT=http.
    throw new Error('MCP_HTTP_TOKEN is required for http transport');
  }

  const httpServer = http.createServer((req, res) => {
    handle(ctx, token, req, res).catch((err) => {
      log.error('http handler error', { error: (err as Error).message });
      if (res.headersSent) res.end();
      else sendJson(res, 500, { error: 'internal error' });
    });
  });

  return new Promise((resolve) => {
    httpServer.listen(ctx.config.MCP_HTTP_PORT, () => {
      const addr = httpServer.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : ctx.config.MCP_HTTP_PORT;
      log.info('second-brain-mcp listening on http', { port });
      resolve(httpServer);
    });
  });
}
