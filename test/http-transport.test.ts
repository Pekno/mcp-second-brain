import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { TopicStore } from '../src/taxonomy/store.js';
import { startHttpServer } from '../src/http.js';
import { loadConfig } from '../src/config.js';
import type { ServerContext } from '../src/context.js';

const TOKEN = 'test-token-123';

let server: Server;
let base: string;
let ctx: ServerContext;

beforeEach(async () => {
  const registry = new AdapterRegistry();
  const store = new TopicStore(':memory:', registry);
  const { config } = loadConfig({
    DATA_DIR: './data',
    MCP_TRANSPORT: 'http',
    MCP_HTTP_TOKEN: TOKEN,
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
  it('rejects /mcp without a bearer token', async () => {
    const res = await post(INIT_BODY);
    expect(res.status).toBe(401);
  });

  it('rejects /mcp with a wrong bearer token', async () => {
    const res = await post(INIT_BODY, { Authorization: 'Bearer wrong' });
    expect(res.status).toBe(401);
  });

  it('answers initialize with the bearer token', async () => {
    const res = await post(INIT_BODY, { Authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { serverInfo: { name: string } } };
    expect(json.result.serverInfo.name).toBe('second-brain-mcp');
  });

  it('answers tools/list on a fresh stateless server (no prior initialize)', async () => {
    const res = await post(
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { Authorization: `Bearer ${TOKEN}` },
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
