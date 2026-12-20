import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { log } from './brain/logging.js';

/**
 * OAuth 2.1 Resource Server token validation — provider-agnostic. The MCP server is only a
 * Resource Server: an external Authorization Server (Keycloak, Auth0, Zitadel, … any OIDC
 * provider) issues access tokens; we just verify them. Token issuance, login, consent, PKCE,
 * and Dynamic Client Registration all live in that AS, never here.
 *
 * Keys are discovered from the issuer's OIDC metadata (`/.well-known/openid-configuration` →
 * `jwks_uri`) lazily on first use and cached by `createRemoteJWKSet`, so the server boots even
 * if the AS is briefly unreachable and refetches keys on rotation.
 */
/**
 * OAuth scope that grants access at all: bare `mcp:access` = the whole brain, `mcp:access:<root>` =
 * that topic subtree (see `tokenScopeRoots` in http.ts). Clients must REQUEST it — an IdP grants
 * only the intersection of requested and allowed scopes (Pocket ID auto-fills solely for
 * client_credentials with no `scope` param) — so it is advertised in the protected-resource
 * metadata and asked for by name in the /ui sign-in.
 */
export const MCP_ACCESS_SCOPE = 'mcp:access';

export interface OAuthSettings {
  /** AS issuer URL, e.g. https://auth.example.com — validated against the token `iss`. */
  issuer: string;
  /** Explicit JWKS URI; if absent it's discovered from the issuer's OIDC metadata. */
  jwksUri?: string;
  /**
   * If set, the token `aud` MUST match one of these (RFC 8707 resource binding). The app wiring
   * (http.ts) defaults this to OAUTH_RESOURCE; pass a list to accept several clients' tokens at the
   * same issuer (e.g. one client per MCP host — Pocket ID stamps aud = client_id, so Claude and
   * ChatGPT each have a different aud). A token whose aud matches none no longer verifies here. Left
   * unset (or an empty list) at this layer, audience is not enforced.
   */
  audience?: string | string[];
  /**
   * If set (OAUTH_ALLOWED_SUBS), only tokens whose `sub` is listed verify: a second lock behind the
   * IdP, so a client or a sign-up opened there by mistake still reaches nothing here. Unset = every
   * subject the IdP issues a token to for this audience.
   */
  allowedSubjects?: string[];
}

export interface TokenVerifier {
  /**
   * The decoded claims iff `token` is a valid, unexpired access token from the configured issuer;
   * `null` otherwise. Fail-closed. Claims are returned so the transport can read per-token
   * authorization data (e.g. the `topic_scope` managed-connection claim).
   */
  verify(token: string): Promise<JWTPayload | null>;
}

interface VerifierDeps {
  /** Inject a key resolver in tests (jose `createLocalJWKSet`); production discovers a remote set. */
  jwks?: JWTVerifyGetKey;
  fetchImpl?: typeof fetch;
}

export function createVerifier(settings: OAuthSettings, deps: VerifierDeps = {}): TokenVerifier {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let keys: JWTVerifyGetKey | undefined = deps.jwks;

  async function resolveKeys(): Promise<JWTVerifyGetKey> {
    if (keys) return keys;
    let jwksUri = settings.jwksUri;
    if (!jwksUri) {
      const url = `${settings.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
      const res = await fetchImpl(url);
      if (!res.ok) throw new Error(`OIDC discovery failed (${res.status}) at ${url}`);
      const meta = (await res.json()) as { jwks_uri?: string };
      if (!meta.jwks_uri) throw new Error(`OIDC metadata at ${url} has no jwks_uri`);
      jwksUri = meta.jwks_uri;
    }
    keys = createRemoteJWKSet(new URL(jwksUri));
    return keys;
  }

  return {
    async verify(token: string): Promise<JWTPayload | null> {
      try {
        const jwks = await resolveKeys();
        const aud = settings.audience;
        const hasAud = Array.isArray(aud) ? aud.length > 0 : Boolean(aud);
        const { payload } = await jwtVerify(token, jwks, {
          issuer: settings.issuer,
          ...(hasAud ? { audience: aud } : {}),
          requiredClaims: ['exp'], // a token that never expires is refused
        });
        if (settings.allowedSubjects?.length && !settings.allowedSubjects.includes(payload.sub ?? '')) {
          log.warn('oauth token refused: subject not in OAUTH_ALLOWED_SUBS', { sub: payload.sub });
          return null;
        }
        return payload;
      } catch (err) {
        log.debug('oauth token rejected', { error: (err as Error).message });
        return null;
      }
    },
  };
}
