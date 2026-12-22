import { z } from 'zod';
import { CERT_SHA256 } from './vault-tls.js';
import { LANGS } from './lang.js';

/**
 * Env loading + validation. Fail fast with a clear message on a missing/invalid
 * key. Source-specific blocks are optional so the server can run with only the
 * subset of adapters you have credentials for (e.g. Obsidian-only during M1).
 */
const schema = z.object({
  // transport
  MCP_TRANSPORT: z.enum(['stdio', 'http']).default('stdio'),
  MCP_HTTP_PORT: z.coerce.number().int().positive().default(8765),

  // oauth — the http transport authenticates via an external OIDC provider (Keycloak, Auth0,
  // Zitadel, …), making this server an OAuth 2.1 Resource Server so Claude's custom connectors can
  // reach it. Required for MCP_TRANSPORT=http. See src/oauth.ts.
  // AS issuer, e.g. https://auth.example.com. https only (the keys that sign every token are fetched
  // from it), except a loopback address for local development and tests.
  OAUTH_ISSUER: z
    .string()
    .url()
    .refine((u) => /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(u), 'OAUTH_ISSUER must be an https URL')
    .optional(),
  OAUTH_RESOURCE: z.string().url().optional(), // this server's canonical https URL, e.g. https://brain.example.com/mcp
  OAUTH_AUDIENCE: z.string().optional(), // required token aud; comma-separate to accept several (e.g. one client_id per MCP host). Defaults to OAUTH_RESOURCE when unset (see http.ts). Client-id entries also drive the web container's browser sign-in (its own env, same names)
  OAUTH_JWKS_URI: z.string().url().optional(), // override OIDC discovery if needed
  OAUTH_ALLOWED_SUBS: z.string().optional(), // comma list of token `sub` values allowed in; unset = whoever the IdP lets through

  // brain-runner API (jobs, account sign-ins, portfolio ledger; the web app's screens), proxied at /ui/runner behind the SAME
  // /ui sign-in — but only for an UNSCOPED session (a managed session never sees it). Unset = 404.
  // Also enables the `runner` adapter: gather-only search over the runner's investment portfolio.
  // The runner publishes no port of its own — this proxy is its only entry, so no password.
  RUNNER_URL: z.string().url().optional(), // e.g. http://brain-runner:8766

  // obsidian — point at the Local REST API plugin of an Obsidian you already run.
  // Defaults to a local desktop instance; override for a remote/headless node.
  OBSIDIAN_API_URL: z.string().url().default('http://127.0.0.1:27123'),
  OBSIDIAN_API_KEY: z.string().optional(),
  // SHA-256 fingerprint of the plugin's self-signed certificate (https URL only). Set = only that
  // certificate is accepted; unset = any certificate is (the plugin's cannot be verified otherwise).
  OBSIDIAN_CERT_SHA256: z.string().regex(CERT_SHA256, 'OBSIDIAN_CERT_SHA256 must be 64 hex digits (colons allowed)').optional(),

  // paperless
  PAPERLESS_URL: z.string().url().optional(),
  PAPERLESS_TOKEN: z.string().optional(),
  PAPERLESS_PUBLIC_URL: z.string().url().optional(),

  // github
  GITHUB_PAT: z.string().optional(),
  GITHUB_OWNER: z.string().optional(),
  LOCAL_REPOS_ROOT: z.string().optional(),

  // immich — self-hosted photo server; auth is the Local API key (x-api-key)
  IMMICH_API_URL: z.string().url().optional(),
  IMMICH_API_KEY: z.string().optional(),
  IMMICH_PUBLIC_URL: z.string().url().optional(),

  // google calendar — your own OAuth client + a refresh token granted once by the calendar's owner
  GCAL_CLIENT_ID: z.string().optional(),
  GCAL_CLIENT_SECRET: z.string().optional(),
  GCAL_REFRESH_TOKEN: z.string().optional(),

  // daily digest — POST a factual agenda digest to a ntfy topic every day at DIGEST_TIME
  // (container-local time). The scheduler is a no-op unless NTFY_URL is set.
  NTFY_URL: z.string().url().optional(), // full topic URL, e.g. https://ntfy.example.com/brain
  NTFY_TOKEN: z.string().optional(), // ntfy access token, if the topic is protected
  DIGEST_TIME: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'DIGEST_TIME must be HH:MM')
    .default('07:30'),
  // false = skip the "Agenda du …" summary push but still schedule today's timed per-item
  // reminders. Unset = off when brain-runner's LLM briefing is scheduled (BRIEFING_TIME, the
  // runner's own key, shared through the stack's .env — read here only for this default), on
  // otherwise. Resolved in the transform below.
  DIGEST_SUMMARY: z
    .enum(['true', 'false', '1', '0'], { message: 'DIGEST_SUMMARY must be true or false' })
    .transform((v) => v === 'true' || v === '1')
    .optional(),
  BRIEFING_TIME: z.string().optional(),

  // managed connection scope (stdio only) — comma-separated topic slugs; this connection then sees
  // only those subtrees and the sources they route. The http transport takes the scope from each
  // bearer token instead (an `mcp:access:<root>` OAuth scope, or a `topic_scope` claim).
  TOPIC_SCOPE: z.string().optional(),

  // Keyword + semantic index of the vault (DATA_DIR/memory.db), a search backend of the vault adapter.
  // Needs the embedding model in <package root>/models (the Docker image ships it); without it, keyword only.
  MEMORY_SEARCH: z
    .enum(['true', 'false', '1', '0'], { message: 'MEMORY_SEARCH must be true or false' })
    .transform((v) => v === 'true' || v === '1')
    .default(false),

  // storage
  DATA_DIR: z.string().default('./data'),
  VAULT_PRIVATE_PREFIX: z.string().default('_Private/'),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // language of what the brain writes itself (digest, pushes, status details) and the agents' default
  APP_LANGUAGE: z.enum(LANGS).default('en'),
}).transform((c) => ({ ...c, DIGEST_SUMMARY: c.DIGEST_SUMMARY ?? !c.BRIEFING_TIME }));

export type Config = z.infer<typeof schema>;

/** Whether each adapter has enough config to be constructed. */
export interface AdapterAvailability {
  obsidian: boolean;
  paperless: boolean;
  github: boolean;
  immich: boolean;
  gcal: boolean;
  runner: boolean;
}

export interface LoadedConfig {
  config: Config;
  available: AdapterAvailability;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  // Treat empty-string env values as unset. docker-compose passes `${VAR:-}` (an empty string)
  // for every optional key, and an optional `.url()` field would otherwise reject "" instead of
  // falling back to undefined/its default.
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== '') cleaned[k] = v;
  }
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const config = parsed.data;

  if (config.MCP_TRANSPORT === 'http' && !config.OAUTH_ISSUER) {
    throw new Error('http transport requires OAUTH_ISSUER (the OAuth issuer URL)');
  }
  if (config.OAUTH_ISSUER && !config.OAUTH_RESOURCE) {
    throw new Error('OAUTH_RESOURCE (this server\'s canonical https URL) is required when OAUTH_ISSUER is set');
  }

  const available: AdapterAvailability = {
    obsidian: Boolean(config.OBSIDIAN_API_URL && config.OBSIDIAN_API_KEY),
    paperless: Boolean(config.PAPERLESS_URL && config.PAPERLESS_TOKEN),
    github: Boolean(config.GITHUB_PAT && config.GITHUB_OWNER),
    immich: Boolean(config.IMMICH_API_URL && config.IMMICH_API_KEY),
    gcal: Boolean(config.GCAL_CLIENT_ID && config.GCAL_CLIENT_SECRET && config.GCAL_REFRESH_TOKEN),
    runner: Boolean(config.RUNNER_URL),
  };

  return { config, available };
}
