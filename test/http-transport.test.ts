import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { startHttpServer, tooManyArrayItems } from '../src/http.js';
import { loadConfig } from '../src/brain/config.js';
import type { ServerContext } from '../src/brain/context.js';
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

  it('refuses a request holding more array items than a tool call needs, before it is validated', async () => {
    const call = (tags: number[]) =>
      post(
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_tags', arguments: { tags } } },
        { Authorization: `Bearer ${validToken}` },
      );
    expect((await call(Array<number>(10_001).fill(0))).status).toBe(413);
    expect((await call(Array<number>(10_000).fill(0))).status).toBe(200);

    expect(tooManyArrayItems({ a: [Array(6_000).fill(0), { b: Array(4_001).fill('x') }] })).toBe(true); // counted across depths
    let deep: unknown = 0;
    for (let i = 0; i < 200_000; i++) deep = { a: deep };
    expect(tooManyArrayItems(deep)).toBe(false); // deeper than the call stack, no crash
    expect(tooManyArrayItems(Object.fromEntries(Array.from({ length: 300_000 }, (_, i) => [`k${i}`, 0])))).toBe(false);
  });

  it('serves /health unauthenticated', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});

describe('managed connections (topic_scope)', () => {
  const NOW = '2026-06-13T00:00:00.000Z';

  function seed(): void {
    ctx.store.createTopic({ slug: 'work', label: 'Work' }, NOW);
    ctx.store.createTopic({ slug: 'work/proj', label: 'Proj' }, NOW);
    ctx.store.createTopic({ slug: 'personal', label: 'Personal' }, NOW);
  }

  async function listTopicSlugs(token: string): Promise<string[]> {
    const res = await post(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_topics', arguments: {} } },
      { Authorization: `Bearer ${token}` },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      result: { structuredContent: { topics: Array<{ slug: string }> } };
    };
    return json.result.structuredContent.topics.map((t) => t.slug);
  }

  it('a topic_scope claim on a globally granted token only sees the scoped subtree', async () => {
    seed();
    const scoped = await oidc.mint({ claims: { topic_scope: 'work' } });
    expect(await listTopicSlugs(scoped)).toEqual(['work', 'work/proj']);
  });

  it('a token with the global mcp:access grant and no claim stays unscoped', async () => {
    seed();
    expect(await listTopicSlugs(validToken)).toEqual(['personal', 'work', 'work/proj']);
  });

  it('a malformed (non-string) topic_scope claim yields an empty view, never full access', async () => {
    seed();
    const broken = await oidc.mint({ claims: { topic_scope: ['work'] } });
    expect(await listTopicSlugs(broken)).toEqual([]);
  });

  it('an mcp:access:<root> OAuth scope scopes the connection (no server-side map)', async () => {
    // The IdP decides which client holds which scope — nothing here is configured per client.
    seed();
    const scoped = await oidc.mint({ claims: { scope: 'openid profile mcp:access:work' } });
    expect(await listTopicSlugs(scoped)).toEqual(['work', 'work/proj']);
    // Several grants union; the bare scope is the global grant.
    const both = await oidc.mint({ claims: { scope: 'mcp:access:work mcp:access:personal' } });
    expect(await listTopicSlugs(both)).toEqual(['personal', 'work', 'work/proj']);
    const full = await oidc.mint({ claims: { scope: 'openid mcp:access' } });
    expect(await listTopicSlugs(full)).toEqual(['personal', 'work', 'work/proj']);
  });

  it('a topic_scope claim only narrows what the scopes grant, and grants nothing by itself', async () => {
    seed();
    // No mcp:access scope (an ID token, or a client the IdP never gave the scope): the claim opens nothing.
    const claimOnly = await oidc.mint({ claims: { scope: 'openid profile', topic_scope: 'work' } });
    expect(await listTopicSlugs(claimOnly)).toEqual([]);
    const noScope = await oidc.mint({ claims: { scope: undefined, topic_scope: 'work' } });
    expect(await listTopicSlugs(noScope)).toEqual([]);
    // It cannot reach outside the granted subtree…
    const outside = await oidc.mint({ claims: { scope: 'mcp:access:work', topic_scope: 'personal' } });
    expect(await listTopicSlugs(outside)).toEqual([]);
    // …but it narrows within it.
    const within = await oidc.mint({ claims: { scope: 'mcp:access:work', topic_scope: 'work/proj' } });
    expect(await listTopicSlugs(within)).toEqual(['work/proj']);
  });

  it('no mcp:access scope = no access (empty view), whatever the token otherwise says', async () => {
    seed();
    const bare = await oidc.mint({ claims: { scope: 'openid profile email' } });
    expect(await listTopicSlugs(bare)).toEqual([]);
    // A non-string scope claim grants nothing either (fail-safe against shape surprises).
    const weird = await oidc.mint({ claims: { scope: ['mcp:access'] } });
    expect(await listTopicSlugs(weird)).toEqual([]);
    // …and a near-miss scope name is not the grant.
    const typo = await oidc.mint({ claims: { scope: 'mcp:accessible' } });
    expect(await listTopicSlugs(typo)).toEqual([]);
  });

  it('?scope= narrows /ui/api/graph to the scoped subtree', async () => {
    seed();
    const res = await fetch(`${base}/ui/api/graph?scope=work`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    expect(res.status).toBe(200);
    const graph = (await res.json()) as { nodes: Array<{ id: string }> };
    const ids = graph.nodes.map((n) => n.id);
    expect(ids).toContain('topic:work');
    expect(ids).toContain('topic:work/proj');
    expect(ids).not.toContain('topic:personal');
  });
});
