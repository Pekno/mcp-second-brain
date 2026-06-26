import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server, IncomingMessage } from 'node:http';
import { createUiGate } from '../src/ipallow.js';
import { startHttpServer } from '../src/http.js';
import { loadConfig } from '../src/config.js';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { TopicStore } from '../src/taxonomy/store.js';
import type { ServerContext } from '../src/context.js';
import { startOidcMock, type OidcMock } from './oidc-mock.js';

function req(remoteAddress: string, xff?: string): IncomingMessage {
  return {
    headers: xff ? { 'x-forwarded-for': xff } : {},
    socket: { remoteAddress },
  } as unknown as IncomingMessage;
}

describe('ui ip allowlist', () => {
  it('allows the direct peer in range and rejects out of range', () => {
    const gate = createUiGate('192.168.1.0/24', false);
    expect(gate.allows(req('192.168.1.50'))).toBe(true);
    expect(gate.allows(req('10.0.0.5'))).toBe(false);
  });

  it('normalizes IPv4-mapped IPv6 peers (::ffff:…)', () => {
    const gate = createUiGate('192.168.1.0/24', false);
    expect(gate.allows(req('::ffff:192.168.1.50'))).toBe(true);
  });

  it('ignores X-Forwarded-For unless TRUST_PROXY is set (no spoofing)', () => {
    const gate = createUiGate('192.168.1.0/24', false);
    // peer is the proxy (out of range); a spoofed XFF must NOT grant access
    expect(gate.allows(req('10.0.0.1', '192.168.1.50'))).toBe(false);
  });

  it('with TRUST_PROXY uses the rightmost X-Forwarded-For hop', () => {
    const gate = createUiGate('192.168.1.0/24', true);
    // a client-prepended fake is leftmost; the real peer the proxy appends is rightmost
    expect(gate.allows(req('10.0.0.1', '8.8.8.8, 192.168.1.50'))).toBe(true);
    expect(gate.allows(req('10.0.0.1', '192.168.1.50, 8.8.8.8'))).toBe(false);
  });

  it('supports multiple CIDRs and IPv6', () => {
    const gate = createUiGate('127.0.0.1/32, ::1/128, 10.0.0.0/8', false);
    expect(gate.allows(req('127.0.0.1'))).toBe(true);
    expect(gate.allows(req('::1'))).toBe(true);
    expect(gate.allows(req('10.1.2.3'))).toBe(true);
    expect(gate.allows(req('172.16.0.1'))).toBe(false);
  });
});

describe('http /ui/api gating by ip allowlist', () => {
  let server: Server;
  let base: string;
  let oidc: OidcMock;

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await oidc.close();
  });

  async function start(extra: Record<string, string>): Promise<void> {
    oidc = await startOidcMock();
    const registry = new AdapterRegistry();
    const store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({
      DATA_DIR: './data',
      MCP_TRANSPORT: 'http',
      OAUTH_ISSUER: oidc.issuer,
      OAUTH_RESOURCE: oidc.resource,
      ...extra,
    } as NodeJS.ProcessEnv);
    const ctx: ServerContext = {
      config: { ...config, MCP_HTTP_PORT: 0 },
      registry,
      store,
      now: () => '2026-06-13T00:00:00.000Z',
    };
    server = await startHttpServer(ctx);
    const { port } = server.address() as AddressInfo;
    base = `http://127.0.0.1:${port}`;
  }

  it('serves /ui/api/graph tokenless from an allowed IP', async () => {
    await start({ UI_ALLOW_CIDR: '127.0.0.1/32, ::1/128' });
    const res = await fetch(`${base}/ui/api/graph`);
    expect(res.status).toBe(200);
  });

  it('falls back to an OAuth token when the IP is not allowed', async () => {
    await start({ UI_ALLOW_CIDR: '10.0.0.0/8' });
    const noAuth = await fetch(`${base}/ui/api/graph`);
    expect(noAuth.status).toBe(401);
    const withToken = await fetch(`${base}/ui/api/graph`, {
      headers: { Authorization: `Bearer ${await oidc.mint()}` },
    });
    expect(withToken.status).toBe(200);
  });

  it('serves the dashboard shell from an allowed IP, the "not allowed" page otherwise', async () => {
    await start({ UI_ALLOW_CIDR: '127.0.0.1/32, ::1/128' });
    const allowed = await fetch(`${base}/ui`);
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toContain('taxonomy graph');
  });

  it('serves the "not allowed" page (403) when the IP is not allowed', async () => {
    await start({ UI_ALLOW_CIDR: '10.0.0.0/8' });
    const denied = await fetch(`${base}/ui`);
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain('Access not allowed');
  });
});
