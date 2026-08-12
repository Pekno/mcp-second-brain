import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { generateKeyPair, SignJWT, exportJWK } from 'jose';

/**
 * A throwaway OIDC issuer for tests: serves /.well-known/openid-configuration + /jwks so the real
 * `createVerifier` discovery + signature path runs end-to-end, and mints signed access tokens.
 * Also implements a minimal authorization-code + PKCE flow (/authorize + /token) so the /ui
 * dashboard sign-in (src/uiauth.ts) can be exercised against a real code exchange.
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

/**
 * @param grants client id → scopes the IdP grants that client on top of what it requested (an API
 *   resource's pre-authorized permissions, e.g. `mcp:access:work`). Returned as the token
 *   response's `scope`, which is where the browser flow reads them from.
 */
export async function startOidcMock(grants: Record<string, string> = {}): Promise<OidcMock> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256', use: 'sig' };
  let issuer = '';

  // Issued authorization codes → what /authorize recorded, for /token to check the PKCE proof.
  const codes = new Map<string, { challenge: string; clientId: string; redirectUri: string; scope: string }>();

  const mintIdToken = (clientId: string): Promise<string> =>
    new SignJWT({ sub: 'test-user' })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(issuer)
      .setAudience(clientId)
      .setIssuedAt()
      .setExpirationTime('3600s')
      .sign(privateKey);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer,
          jwks_uri: `${issuer}/jwks`,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
        }),
      );
      return;
    }
    if (url.pathname === '/jwks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (url.pathname === '/authorize') {
      const code = randomUUID();
      codes.set(code, {
        challenge: url.searchParams.get('code_challenge') ?? '',
        clientId: url.searchParams.get('client_id') ?? '',
        redirectUri: url.searchParams.get('redirect_uri') ?? '',
        scope: url.searchParams.get('scope') ?? '',
      });
      const back = new URL(url.searchParams.get('redirect_uri') ?? '');
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      res.writeHead(302, { Location: back.toString() });
      res.end();
      return;
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
      req.on('end', () => {
        void (async () => {
          const form = new URLSearchParams(raw);
          const rec = codes.get(form.get('code') ?? '');
          const proof = createHash('sha256')
            .update(form.get('code_verifier') ?? '')
            .digest('base64url');
          if (
            !rec ||
            rec.challenge !== proof ||
            rec.clientId !== form.get('client_id') ||
            rec.redirectUri !== form.get('redirect_uri')
          ) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'test-access-token',
              token_type: 'Bearer',
              scope: [rec.scope, grants[rec.clientId]].filter(Boolean).join(' '),
              id_token: await mintIdToken(rec.clientId),
            }),
          );
        })();
      });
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
      // Default = a client granted the global `mcp:access`; override `scope` for the scoped cases.
      let jwt = new SignJWT({ scope: 'openid mcp:access', ...claims })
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
