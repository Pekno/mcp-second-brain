import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { log } from './logging.js';
import { FLOW_COOKIE, readCookie } from './session.js';
import type { WebConfig } from './config.js';

/**
 * Browser sign-in: an OIDC authorization-code + PKCE flow against the SAME provider and a client
 * the brain's /mcp trusts (a client id from OAUTH_AUDIENCE — first by default, `?client=` picks
 * another): MCP access and UI access are one grant. The ID token is verified with the issuer's
 * JWKS; the ACCESS token is what gets kept (server-side, see session.ts) and sent to the brain,
 * which derives the topic scope from it exactly as for /mcp. Which person may sign in as which
 * client is the IdP's call.
 *
 * Fail-closed throughout: a missing/tampered/expired flow cookie, a bad state or a failed exchange
 * yields no session, never a fallback view.
 */

/** OAuth scope the brain's access hangs off (kept in step with src/oauth.ts MCP_ACCESS_SCOPE). */
export const MCP_ACCESS_SCOPE = 'mcp:access';

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** ms epoch */
  expiresAt: number;
}

export interface Oidc {
  /** 302 target + flow cookie that starts the login; `ret` is the /ui path + query to restore after. */
  loginRedirect(ret: string, client?: string | null): Promise<{ location: string; cookie: string }>;
  /** Finish /ui/callback: verify state + exchange the code. Null on ANY failure (fail-closed). */
  handleCallback(
    url: URL,
    cookieHeader: string | undefined,
  ): Promise<{ location: string; clearCookie: string; clientId: string; tokens: TokenSet } | null>;
  /** Swap a refresh token for a new access token; null when the IdP refuses. */
  refresh(clientId: string, refreshToken: string): Promise<TokenSet | null>;
}

interface Deps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Tests inject a key resolver; production discovers the issuer's JWKS. */
  jwks?: JWTVerifyGetKey;
}

const FLOW_TTL_S = 600;

const hmac = (secret: Buffer, value: string): string => createHmac('sha256', secret).update(value).digest('base64url');

/** value → `base64url(json).mac` */
function seal(secret: Buffer, payload: unknown): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${hmac(secret, body)}`;
}

/** Inverse of `seal`; null unless the MAC verifies. */
function unseal(secret: Buffer, sealed: string | undefined): unknown {
  if (!sealed) return null;
  const dot = sealed.lastIndexOf('.');
  if (dot < 0) return null;
  const body = sealed.slice(0, dot);
  const got = Buffer.from(sealed.slice(dot + 1));
  const want = Buffer.from(hmac(secret, body));
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function createOidc(cfg: WebConfig, deps: Deps = {}): Oidc {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const defaultClient = cfg.clientIds[0]!; // config guarantees at least one
  // shortcut: boot-random flow-cookie secret — a login in flight at restart just restarts
  const secret = randomBytes(32);
  const attrs = `Path=/ui; HttpOnly; SameSite=Lax${cfg.origin.startsWith('https:') ? '; Secure' : ''}`;

  let meta: { authorize: string; token: string; jwksUri: string } | undefined;
  async function discover(): Promise<{ authorize: string; token: string; jwksUri: string }> {
    if (meta) return meta;
    const url = `${cfg.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const res = await fetchImpl(url);
    if (!res.ok) throw new Error(`OIDC discovery failed (${res.status}) at ${url}`);
    const m = (await res.json()) as { authorization_endpoint?: string; token_endpoint?: string; jwks_uri?: string };
    const jwksUri = cfg.jwksUri ?? m.jwks_uri;
    if (!m.authorization_endpoint || !m.token_endpoint || !jwksUri) {
      throw new Error(`OIDC metadata at ${url} lacks authorization_endpoint/token_endpoint/jwks_uri`);
    }
    meta = { authorize: m.authorization_endpoint, token: m.token_endpoint, jwksUri };
    return meta;
  }

  let keys = deps.jwks;
  async function verifyIdToken(idToken: string): Promise<boolean> {
    try {
      keys ??= createRemoteJWKSet(new URL((await discover()).jwksUri));
      // The ID token is minted FOR the client, so its aud is one of the client ids.
      await jwtVerify(idToken, keys, { issuer: cfg.issuer, audience: cfg.clientIds });
      return true;
    } catch {
      return false;
    }
  }

  async function tokenRequest(body: URLSearchParams): Promise<Response> {
    const { token } = await discover();
    return fetchImpl(token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  }

  function toTokenSet(t: { access_token?: string; refresh_token?: string; expires_in?: number }, fallbackRefresh?: string): TokenSet | null {
    if (!t.access_token) return null;
    // No expires_in: assume short, so the refresh/401 path decides instead of a stale token lingering.
    const ttl = typeof t.expires_in === 'number' && t.expires_in > 0 ? t.expires_in : 300;
    return { accessToken: t.access_token, refreshToken: t.refresh_token ?? fallbackRefresh, expiresAt: now() + ttl * 1000 };
  }

  return {
    async loginRedirect(ret, client) {
      // Only a configured audience client may be requested; anything else falls back to the default.
      const cid = client && cfg.clientIds.includes(client) ? client : defaultClient;
      const { authorize } = await discover();
      const state = randomBytes(16).toString('base64url');
      const codeVerifier = randomBytes(32).toString('base64url');
      const location = new URL(authorize);
      location.searchParams.set('response_type', 'code');
      location.searchParams.set('client_id', cid);
      location.searchParams.set('redirect_uri', cfg.redirectUri);
      // Ask for the access scope by name: an IdP grants requested ∩ allowed, so a login that
      // requested only `openid` would get a token the brain shows an EMPTY view for (fail-closed).
      // `resource` names the API the scope hangs off — without it the scope isn't even resolvable.
      location.searchParams.set('scope', `openid ${MCP_ACCESS_SCOPE}`);
      location.searchParams.set('resource', cfg.resource);
      location.searchParams.set('state', state);
      location.searchParams.set('code_challenge', createHash('sha256').update(codeVerifier).digest('base64url'));
      location.searchParams.set('code_challenge_method', 'S256');
      // Return only to a /ui page (no `//`, so never off-origin), with a printable query string.
      const safeRet = /^\/ui(\/[\w.~-]+)*\/?(\?[\x20-\x7e]*)?$/.test(ret) ? ret : '/ui';
      const flow = seal(secret, { st: state, cv: codeVerifier, cid, ret: safeRet, exp: Math.floor(now() / 1000) + FLOW_TTL_S });
      return { location: location.toString(), cookie: `${FLOW_COOKIE}=${flow}; Max-Age=${FLOW_TTL_S}; ${attrs}` };
    },

    async handleCallback(url, cookieHeader) {
      const flow = unseal(secret, readCookie(cookieHeader, FLOW_COOKIE)) as
        | { st?: unknown; cv?: unknown; cid?: unknown; ret?: unknown; exp?: unknown }
        | null;
      const code = url.searchParams.get('code');
      if (
        !flow ||
        typeof flow.st !== 'string' ||
        typeof flow.cv !== 'string' ||
        typeof flow.cid !== 'string' ||
        !cfg.clientIds.includes(flow.cid) ||
        typeof flow.exp !== 'number' ||
        flow.exp < Math.floor(now() / 1000) ||
        !code ||
        url.searchParams.get('state') !== flow.st
      ) {
        log.warn('ui login: flow cookie/state check failed', { hasFlow: Boolean(flow), hasCode: Boolean(code) });
        return null;
      }
      const res = await tokenRequest(
        new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: cfg.redirectUri,
          client_id: flow.cid,
          code_verifier: flow.cv,
          resource: cfg.resource,
        }),
      );
      if (!res.ok) {
        // The OAuth error body (e.g. `invalid_client` vs `invalid_grant`) is the only way to tell a
        // missing client secret from a spent code; it never contains credentials.
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        log.warn('ui login: token exchange failed', { status: res.status, detail });
        return null;
      }
      const t = (await res.json()) as { id_token?: string; access_token?: string; refresh_token?: string; expires_in?: number };
      if (!t.id_token || !(await verifyIdToken(t.id_token))) {
        log.warn('ui login: id_token missing or invalid');
        return null;
      }
      const tokens = toTokenSet(t);
      if (!tokens) {
        log.warn('ui login: no access_token in the token response');
        return null;
      }
      return {
        location: typeof flow.ret === 'string' ? flow.ret : '/ui',
        clearCookie: `${FLOW_COOKIE}=; Max-Age=0; ${attrs}`,
        clientId: flow.cid,
        tokens,
      };
    },

    async refresh(clientId, refreshToken) {
      try {
        const res = await tokenRequest(
          new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, resource: cfg.resource }),
        );
        if (!res.ok) {
          log.warn('ui token refresh refused', { status: res.status });
          return null;
        }
        // Some IdPs rotate the refresh token, some keep it: keep the old one when no new one comes.
        return toTokenSet((await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number }, refreshToken);
      } catch (e) {
        log.warn('ui token refresh failed', { error: (e as Error).message });
        return null;
      }
    },
  };
}

/** Attributes the session cookie is set with (same as the flow cookie's). */
export const cookieAttrs = (origin: string): string => `Path=/ui; HttpOnly; SameSite=Lax${origin.startsWith('https:') ? '; Secure' : ''}`;
