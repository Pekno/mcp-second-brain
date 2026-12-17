import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

/**
 * A throwaway OIDC provider: discovery, JWKS, and an authorization-code + PKCE flow (/authorize,
 * /token incl. refresh_token). Access tokens are opaque strings registered in `tokens` (token →
 * granted scope), which the fake brain reads — so "what the IdP granted" is what the brain sees.
 */
export interface Idp {
  issuer: string;
  tokens: Map<string, string>;
  /** Every /token form posted, for assertions (codes and verifiers are test data). */
  tokenCalls: URLSearchParams[];
  /** refresh token → client id; clear it to make the IdP refuse every refresh. */
  refreshTokens: Map<string, string>;
  close(): Promise<void>;
}

export async function startIdp(opts: {
  /** client id → scope granted to it (what the AS would grant: requested ∩ allowed). */
  clients: Record<string, string>;
  refresh?: boolean;
  expiresIn?: number;
  /** Serve an ID token for the wrong audience, to prove it is rejected. */
  badIdToken?: boolean;
}): Promise<Idp> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256', use: 'sig' };
  const tokens = new Map<string, string>();
  const tokenCalls: URLSearchParams[] = [];
  const codes = new Map<string, { challenge: string; clientId: string; redirectUri: string; scope: string }>();
  const refreshes = new Map<string, string>();
  let issuer = '';
  let n = 0;

  const idToken = (clientId: string) =>
    new SignJWT({ sub: 'user' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k' })
      .setIssuer(issuer)
      .setAudience(opts.badIdToken ? 'someone-else' : clientId)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);

  const grant = (clientId: string) => {
    const access = `at-${++n}`;
    tokens.set(access, opts.clients[clientId] ?? '');
    const body: Record<string, unknown> = { access_token: access, token_type: 'Bearer', expires_in: opts.expiresIn ?? 3600 };
    if (opts.refresh) {
      const rt = `rt-${n}`;
      refreshes.set(rt, clientId);
      body['refresh_token'] = rt;
    }
    return body;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, { issuer, jwks_uri: `${issuer}/jwks`, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [jwk] });
    if (url.pathname === '/authorize') {
      const scope = url.searchParams.get('scope') ?? '';
      // A custom scope needs the RFC 8707 resource (Pocket ID: no resource = identity scopes only).
      if (!url.searchParams.get('resource') && scope.split(' ').some((s) => s !== 'openid')) return json(400, { error: 'invalid_scope' });
      const code = randomUUID();
      codes.set(code, {
        challenge: url.searchParams.get('code_challenge') ?? '',
        clientId: url.searchParams.get('client_id') ?? '',
        redirectUri: url.searchParams.get('redirect_uri') ?? '',
        scope,
      });
      const back = new URL(url.searchParams.get('redirect_uri') ?? '');
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      res.writeHead(302, { Location: back.toString() });
      return void res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
      req.on('end', () => {
        void (async () => {
          const form = new URLSearchParams(raw);
          tokenCalls.push(form);
          if (form.get('grant_type') === 'refresh_token') {
            const cid = refreshes.get(form.get('refresh_token') ?? '');
            if (!cid || cid !== form.get('client_id')) return json(400, { error: 'invalid_grant' });
            return json(200, grant(cid));
          }
          const rec = codes.get(form.get('code') ?? '');
          const proof = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
          if (!rec || rec.challenge !== proof || rec.clientId !== form.get('client_id') || rec.redirectUri !== form.get('redirect_uri')) {
            return json(400, { error: 'invalid_grant' });
          }
          codes.delete(form.get('code')!);
          json(200, { ...grant(rec.clientId), id_token: await idToken(rec.clientId) });
        })();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { issuer, tokens, tokenCalls, refreshTokens: refreshes, close: () => new Promise<void>((r) => server.close(() => r())) };
}
