import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPair, SignJWT, exportJWK } from 'jose';

/**
 * A throwaway OIDC issuer for tests: serves /.well-known/openid-configuration + /jwks so the real
 * `createVerifier` discovery + signature path runs end-to-end, and mints signed access tokens.
 */
export interface OidcMock {
  issuer: string;
  resource: string;
  mint(overrides?: {
    issuer?: string;
    expSeconds?: number;
    /** Token `aud`; defaults to `resource`. Pass null to omit the claim entirely. */
    audience?: string | null;
    /** Extra claims to embed (e.g. { topic_scope: 'work' }). */
    claims?: Record<string, unknown>;
  }): Promise<string>;
  close(): Promise<void>;
}

export async function startOidcMock(): Promise<OidcMock> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256', use: 'sig' };
  let issuer = '';

  const server = http.createServer((req, res) => {
    if (req.url === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }));
      return;
    }
    if (req.url === '/jwks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  issuer = `http://127.0.0.1:${port}`;

  const resource = 'https://brain.example.com/mcp';
  return {
    issuer,
    resource,
    mint: ({ issuer: iss = issuer, expSeconds = 3600, audience = resource, claims = {} } = {}) => {
      let jwt = new SignJWT({ scope: 'openid', ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'test' })
        .setIssuer(iss)
        .setIssuedAt()
        .setExpirationTime(`${expSeconds}s`);
      if (audience !== null) jwt = jwt.setAudience(audience);
      return jwt.sign(privateKey);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
