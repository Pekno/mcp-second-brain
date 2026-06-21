import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { TopicStore } from '../src/taxonomy/store.js';
import { startHttpServer } from '../src/http.js';
import { loadConfig } from '../src/config.js';
import type { ServerContext } from '../src/context.js';
import { startOidcMock, type OidcMock } from './oidc-mock.js';

let server: Server;
let base: string;
let ctx: ServerContext;
let oidc: OidcMock;
let validToken: string;

beforeEach(async () => {
  oidc = await startOidcMock();
  validToken = await oidc.mint();
  const registry = new AdapterRegistry();
  const store = new TopicStore(':memory:', registry);
  const { config } = loadConfig({
    DATA_DIR: './data',
    MCP_TRANSPORT: 'http',
    OAUTH_ISSUER: oidc.issuer,
    OAUTH_RESOURCE: oidc.resource,
  } as NodeJS.ProcessEnv);
  // Port 0 → OS-assigned ephemeral port (config is already validated; we override the object).
  ctx = {
    config: { ...config, MCP_HTTP_PORT: 0 },
    registry,
    store,
    now: () => '2026-06-13T00:00:00.000Z',
  };
  server = await startHttpServer(ctx);
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await oidc.close();
});

const INIT_BODY = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  },
};

function post(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe('http transport', () => {
  it('rejects /mcp without an access token', async () => {
    const res = await post(INIT_BODY);
    expect(res.status).toBe(401);
  });

  it('rejects /mcp with a bogus access token', async () => {
    const res = await post(INIT_BODY, { Authorization: 'Bearer not-a-jwt' });
    expect(res.status).toBe(401);
  });

  it('rejects /mcp with a token from the wrong issuer', async () => {
    const foreign = await oidc.mint({ issuer: 'https://evil.example.com' });
    const res = await post(INIT_BODY, { Authorization: `Bearer ${foreign}` });
    expect(res.status).toBe(401);
  });

  it('rejects a token minted for a different audience (RFC 8707 resource binding, default on)', async () => {
    const otherAud = await oidc.mint({ audience: 'https://other.example.com' });
    const res = await post(INIT_BODY, { Authorization: `Bearer ${otherAud}` });
    expect(res.status).toBe(401);
  });

  it('rejects a token with no audience claim (audience defaults to OAUTH_RESOURCE)', async () => {
    const noAud = await oidc.mint({ audience: null });
    const res = await post(INIT_BODY, { Authorization: `Bearer ${noAud}` });
    expect(res.status).toBe(401);
  });

  it('answers initialize with a valid OAuth token', async () => {
    const res = await post(INIT_BODY, { Authorization: `Bearer ${validToken}` });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { serverInfo: { name: string } } };
    expect(json.result.serverInfo.name).toBe('second-brain-mcp');
  });

  it('answers tools/list on a fresh stateless server (no prior initialize)', async () => {
    const res = await post(
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { Authorization: `Bearer ${validToken}` },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    const names = json.result.tools.map((t) => t.name);
    expect(names).toContain('create_note');
  });

  it('serves /health unauthenticated', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});
