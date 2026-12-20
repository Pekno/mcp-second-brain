import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } from 'jose';
import { createVerifier } from '../src/oauth.js';
import { startHttpServer } from '../src/http.js';
import { loadConfig } from '../src/brain/config.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import type { ServerContext } from '../src/brain/context.js';

const ISSUER = 'https://auth.example.com';
const RESOURCE = 'https://brain.example.com/mcp';

type Key = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

async function localKeys() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  return { privateKey, jwks: createLocalJWKSet({ keys: [jwk] }) };
}

function sign(privateKey: Key) {
  return new SignJWT({ scope: 'openid' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setIssuedAt();
}

describe('oauth token verifier', () => {
  it('accepts a valid token and rejects tampered / expired / wrong-issuer / garbage tokens', async () => {
    const { privateKey, jwks } = await localKeys();
    const verifier = createVerifier({ issuer: ISSUER }, { jwks });

    const good = await sign(privateKey).setExpirationTime('1h').sign(privateKey);
    expect(await verifier.verify(good)).toMatchObject({ iss: ISSUER, scope: 'openid' });

    const wrongIssuer = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('https://evil.example.com')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
    expect(await verifier.verify(wrongIssuer)).toBeNull();

    const nowSec = Math.floor(Date.now() / 1000);
    const expired = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setIssuedAt(nowSec - 7200)
      .setExpirationTime(nowSec - 3600)
      .sign(privateKey);
    expect(await verifier.verify(expired)).toBeNull();

    // a token signed by an unrelated key fails signature verification against our JWKS
    const other = await generateKeyPair('RS256');
    const badSig = await sign(other.privateKey).setExpirationTime('1h').sign(other.privateKey);
    expect(await verifier.verify(badSig)).toBeNull();

    expect(await verifier.verify('not-a-jwt')).toBeNull();
  });

  it('refuses a token that never expires', async () => {
    const { privateKey, jwks } = await localKeys();
    const verifier = createVerifier({ issuer: ISSUER }, { jwks });
    expect(await verifier.verify(await sign(privateKey).sign(privateKey))).toBeNull();
  });

  it('with an allowed-subjects list, only a listed sub verifies', async () => {
    const { privateKey, jwks } = await localKeys();
    const tokenFor = (sub?: string) => {
      const jwt = sign(privateKey).setExpirationTime('1h');
      return (sub ? jwt.setSubject(sub) : jwt).sign(privateKey);
    };
    const locked = createVerifier({ issuer: ISSUER, allowedSubjects: ['owner', 'runner-client'] }, { jwks });
    expect(await locked.verify(await tokenFor('owner'))).toMatchObject({ sub: 'owner' });
    expect(await locked.verify(await tokenFor('runner-client'))).not.toBeNull();
    expect(await locked.verify(await tokenFor('stranger'))).toBeNull();
    expect(await locked.verify(await tokenFor())).toBeNull(); // no sub at all
    // Unset or empty = the IdP alone decides, as before.
    const open = createVerifier({ issuer: ISSUER, allowedSubjects: [] }, { jwks });
    expect(await open.verify(await tokenFor('stranger'))).not.toBeNull();
  });

  it('enforces audience only when configured', async () => {
    const { privateKey, jwks } = await localKeys();
    const tokenForOtherAud = () =>
      sign(privateKey).setAudience('https://other.example.com').setExpirationTime('1h').sign(privateKey);

    // no audience configured → aud ignored (tolerant default)
    const lax = createVerifier({ issuer: ISSUER }, { jwks });
    expect(await lax.verify(await tokenForOtherAud())).not.toBeNull();

    // audience configured → mismatched aud rejected
    const strict = createVerifier({ issuer: ISSUER, audience: RESOURCE }, { jwks });
    expect(await strict.verify(await tokenForOtherAud())).toBeNull();
  });

  it('accepts a token whose aud matches any of several configured audiences (multi-client)', async () => {
    const { privateKey, jwks } = await localKeys();
    const sign1 = (aud: string) => sign(privateKey).setAudience(aud).setExpirationTime('1h').sign(privateKey);
    // one client_id per MCP host (Claude + ChatGPT), each minting aud = its own client_id
    const verifier = createVerifier({ issuer: ISSUER, audience: ['claude-client', 'chatgpt-client'] }, { jwks });
    expect(await verifier.verify(await sign1('claude-client'))).not.toBeNull();
    expect(await verifier.verify(await sign1('chatgpt-client'))).not.toBeNull();
    expect(await verifier.verify(await sign1('stranger-client'))).toBeNull();
  });
});

describe('http transport (oauth resource server)', () => {
  let server: Server;
  let base: string;

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function start(): Promise<void> {
    const registry = new AdapterRegistry();
    const store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({
      DATA_DIR: './data',
      MCP_TRANSPORT: 'http',
      OAUTH_ISSUER: ISSUER,
      OAUTH_RESOURCE: RESOURCE,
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

  it('publishes protected-resource metadata pointing at the issuer', async () => {
    await start();
    const res = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: RESOURCE,
      authorization_servers: [ISSUER],
      // mcp:access is advertised so clients REQUEST it — an unrequested scope is never granted,
      // and a token without it gets an empty view.
      scopes_supported: ['openid', 'profile', 'email', 'mcp:access'],
    });
  });

  it('challenges unauthenticated /mcp with a WWW-Authenticate resource_metadata pointer', async () => {
    await start();
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://brain.example.com/.well-known/oauth-protected-resource"',
    );
  });
});
