import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { JWTPayload } from 'jose';
import { createVerifier, MCP_ACCESS_SCOPE, type TokenVerifier } from '../oauth.js';
import { log } from '../brain/logging.js';

/**
 * Browser sign-in for the read-only `/ui` dashboard — an OIDC authorization-code + PKCE flow
 * against the SAME provider AND a client that `/mcp` trusts (a client id from OAUTH_AUDIENCE —
 * the first by default, `?client=` picks another): MCP access and UI access are one grant, never
 * two. A browser can't present a bearer token, so the dashboard redirects to the IdP, exchanges
 * the code, verifies the ID token with the issuer's JWKS, then holds an HMAC-signed session
 * cookie. The topic scope is derived from the verified token (the login's granted `mcp:access:*`
 * scopes / a `topic_scope` claim) at login and sealed into the session — the same view that client
 * gets on `/mcp`; `?scope=` can only narrow it. Which PERSON may sign in as which client is the IdP's
 * call (e.g. Pocket ID allowed-user-groups per client) — that's where the managed/full split is
 * actually enforced.
 *
 * Fail-closed throughout: a missing/tampered/expired cookie or a failed exchange yields no
 * session, never a fallback view.
 */
export interface UiAuthSettings {
  /** OIDC issuer (OAUTH_ISSUER) — authorize/token endpoints come from its discovery document. */
  issuer: string;
  /** The /mcp clients the browser flow may run as (client ids from OAUTH_AUDIENCE, first = default). */
  clientIds: string[];
  /** Absolute URL of this server's /ui/callback (derived from the OAUTH_RESOURCE origin). */
  redirectUri: string;
  /**
   * RFC 8707 resource indicator (OAUTH_RESOURCE) — the API that MCP_ACCESS_SCOPE belongs to.
   * Required: an AS resolves a custom scope against the targeted resource, so a request without it
   * can be granted standard scopes only and asking for `mcp:access` fails outright.
   */
  resource: string;
  /** Maps verified ID-token claims to topic-scope roots (undefined = unscoped). */
  scopeOf: (payload: JWTPayload) => string[] | undefined;
}

export interface UiSession {
  /** Topic-scope roots sealed into the session at login; undefined = unscoped. */
  roots: string[] | undefined;
}

export interface UiAuth {
  /**
   * 302 target + flow cookie that starts the login; `ret` is the /ui path + query to restore after.
   * `client` picks which configured client id to sign in as (unknown/absent = the default, first).
   */
  loginRedirect(ret: string, client?: string | null): Promise<{ location: string; cookie: string }>;
  /** Finish /ui/callback: verify state + exchange the code. Null on ANY failure (fail-closed). */
  handleCallback(url: URL, cookieHeader: string | undefined): Promise<{ location: string; cookies: string[] } | null>;
  /** The session sealed in the Cookie header, iff its signature and expiry hold; else null. */
  session(cookieHeader: string | undefined): UiSession | null;
}

interface UiAuthDeps {
  fetchImpl?: typeof fetch;
  /** Inject a verifier in tests; production verifies ID tokens via the issuer's JWKS. */
  verifier?: TokenVerifier;
}

const FLOW_COOKIE = 'ui_oidc';
const SESSION_COOKIE = 'ui_session';
const FLOW_TTL_S = 600;
// ponytail: fixed 8h session, re-login is a silent IdP round-trip; token-refresh if that ever hurts
const SESSION_TTL_S = 8 * 3600;

const epoch = (): number => Math.floor(Date.now() / 1000);

function hmac(secret: Buffer, value: string): string {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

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

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function createUiAuth(settings: UiAuthSettings, deps: UiAuthDeps = {}): UiAuth {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const defaultClient = settings.clientIds[0];
  if (!defaultClient) throw new Error('ui auth requires at least one client id');
  const verifier =
    deps.verifier ??
    // The ID token is minted FOR the dashboard client, so its aud is one of the client ids.
    createVerifier({ issuer: settings.issuer, audience: settings.clientIds });
  // ponytail: boot-random cookie secret — sessions reset on restart, which is fine for a dashboard
  const secret = randomBytes(32);
  const attrs = `Path=/ui; HttpOnly; SameSite=Lax${settings.redirectUri.startsWith('https:') ? '; Secure' : ''}`;

  let endpoints: { authorize: string; token: string } | undefined;
  async function discover(): Promise<{ authorize: string; token: string }> {
    if (endpoints) return endpoints;
    const url = `${settings.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const res = await fetchImpl(url);
    if (!res.ok) throw new Error(`OIDC discovery failed (${res.status}) at ${url}`);
    const meta = (await res.json()) as { authorization_endpoint?: string; token_endpoint?: string };
    if (!meta.authorization_endpoint || !meta.token_endpoint) {
      throw new Error(`OIDC metadata at ${url} lacks authorization_endpoint/token_endpoint`);
    }
    endpoints = { authorize: meta.authorization_endpoint, token: meta.token_endpoint };
    return endpoints;
  }

  return {
    async loginRedirect(ret: string, client?: string | null) {
      // Only a configured audience client may be requested; anything else falls back to the default.
      const cid = client && settings.clientIds.includes(client) ? client : defaultClient;
      const { authorize } = await discover();
      const state = randomBytes(16).toString('base64url');
      const codeVerifier = randomBytes(32).toString('base64url');
      const location = new URL(authorize);
      location.searchParams.set('response_type', 'code');
      location.searchParams.set('client_id', cid);
      location.searchParams.set('redirect_uri', settings.redirectUri);
      // Ask for the access scope by name: an IdP grants requested ∩ allowed, so a login that
      // requested only `openid` would seal an EMPTY view (fail-closed). A client the IdP hasn't
      // been granted it for fails here rather than signing in blind. `resource` names the API the
      // scope hangs off — without it the scope isn't even resolvable.
      location.searchParams.set('scope', `openid ${MCP_ACCESS_SCOPE}`);
      location.searchParams.set('resource', settings.resource);
      location.searchParams.set('state', state);
      location.searchParams.set('code_challenge', createHash('sha256').update(codeVerifier).digest('base64url'));
      location.searchParams.set('code_challenge_method', 'S256');
      // Return only to a /ui page (no `//`, so never off-origin), with a printable query string.
      const safeRet = /^\/ui(\/[\w.~-]+)*\/?(\?[\x20-\x7e]*)?$/.test(ret) ? ret : '/ui';
      const flow = seal(secret, { st: state, cv: codeVerifier, cid, ret: safeRet, exp: epoch() + FLOW_TTL_S });
      return {
        location: location.toString(),
        cookie: `${FLOW_COOKIE}=${flow}; Max-Age=${FLOW_TTL_S}; ${attrs}`,
      };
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
        !settings.clientIds.includes(flow.cid) ||
        typeof flow.exp !== 'number' ||
        flow.exp < epoch() ||
        !code ||
        url.searchParams.get('state') !== flow.st
      ) {
        log.warn('ui login: flow cookie/state check failed', {
          hasFlow: Boolean(flow),
          hasCode: Boolean(code),
          expired: typeof flow?.exp === 'number' && flow.exp < epoch(),
        });
        return null;
      }
      const { token } = await discover();
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: settings.redirectUri,
        client_id: flow.cid,
        code_verifier: flow.cv,
        resource: settings.resource,
      });
      const res = await fetchImpl(token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      if (!res.ok) {
        // The OAuth error body (e.g. `invalid_client` vs `invalid_grant`) is the only way to
        // tell a missing client secret from a spent code; it never contains credentials.
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        log.warn('ui login: token exchange failed', { status: res.status, detail });
        return null;
      }
      const tokens = (await res.json()) as { id_token?: string; scope?: string };
      const payload = tokens.id_token ? await verifier.verify(tokens.id_token) : null;
      if (!payload) {
        log.warn('ui login: id_token missing or invalid');
        return null;
      }
      // Scopes ride the access token, never the ID token — merge the granted `scope` from the
      // token response (straight from the IdP over TLS) so scopeOf sees what a /mcp bearer carries.
      const roots = settings.scopeOf(
        typeof tokens.scope === 'string' ? { ...payload, scope: tokens.scope } : payload,
      );
      const session = seal(secret, { s: roots ?? null, exp: epoch() + SESSION_TTL_S });
      return {
        location: typeof flow.ret === 'string' ? flow.ret : '/ui',
        cookies: [
          `${SESSION_COOKIE}=${session}; Max-Age=${SESSION_TTL_S}; ${attrs}`,
          `${FLOW_COOKIE}=; Max-Age=0; ${attrs}`,
        ],
      };
    },

    session(cookieHeader) {
      const data = unseal(secret, readCookie(cookieHeader, SESSION_COOKIE)) as
        | { s?: unknown; exp?: unknown }
        | null;
      if (!data || typeof data.exp !== 'number' || data.exp < epoch()) return null;
      if (data.s === null) return { roots: undefined };
      if (Array.isArray(data.s) && data.s.every((r) => typeof r === 'string')) {
        return { roots: data.s as string[] };
      }
      return null; // unexpected shape — fail closed
    },
  };
}
