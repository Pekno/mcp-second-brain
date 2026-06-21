import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { log } from './logging.js';

/**
 * OAuth 2.1 Resource Server token validation — provider-agnostic. The MCP server is only a
 * Resource Server: an external Authorization Server (Pocket ID, Keycloak, Auth0, … any OIDC
 * provider) issues access tokens; we just verify them. Token issuance, login, consent, PKCE,
 * and Dynamic Client Registration all live in that AS, never here.
 *
 * Keys are discovered from the issuer's OIDC metadata (`/.well-known/openid-configuration` →
 * `jwks_uri`) lazily on first use and cached by `createRemoteJWKSet`, so the server boots even
 * if the AS is briefly unreachable and refetches keys on rotation.
 */
export interface OAuthSettings {
  /** AS issuer URL, e.g. https://auth.example.com — validated against the token `iss`. */
  issuer: string;
  /** Explicit JWKS URI; if absent it's discovered from the issuer's OIDC metadata. */
  jwksUri?: string;
  /**
   * If set, the token `aud` MUST match (RFC 8707 resource binding). Left unset, audience is
   * NOT enforced — many providers (e.g. Pocket ID) don't let you pin a custom resource
   * audience, and a single-user homelab with one client gets little from it.
   * ponytail: audience-binding off by default; set OAUTH_AUDIENCE to opt into the stricter check.
   */
  audience?: string;
}

export interface TokenVerifier {
  /** True iff `token` is a valid, unexpired access token from the configured issuer. Fail-closed. */
  verify(token: string): Promise<boolean>;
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
    async verify(token: string): Promise<boolean> {
      try {
        const jwks = await resolveKeys();
        await jwtVerify(token, jwks, {
          issuer: settings.issuer,
          ...(settings.audience ? { audience: settings.audience } : {}),
        });
        return true;
      } catch (err) {
        log.debug('oauth token rejected', { error: (err as Error).message });
        return false;
      }
    },
  };
}
