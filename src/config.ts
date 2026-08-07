import { z } from 'zod';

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
  OAUTH_ISSUER: z.string().url().optional(), // AS issuer, e.g. https://auth.example.com
  OAUTH_RESOURCE: z.string().url().optional(), // this server's canonical https URL, e.g. https://brain.example.com/mcp
  OAUTH_AUDIENCE: z.string().optional(), // required token aud; comma-separate to accept several (e.g. one client_id per MCP host). Defaults to OAUTH_RESOURCE when unset (see http.ts). Client-id entries also drive the /ui browser sign-in — first is the default, /ui?client=<id> picks another (add <origin>/ui/callback to each such client at the IdP)
  OAUTH_JWKS_URI: z.string().url().optional(), // override OIDC discovery if needed

  // brain-runner ops dashboard (jobs, account sign-ins), proxied at /ui/runner behind the SAME
  // /ui sign-in — but only for an UNSCOPED session (a managed session never sees it). Unset = 404.
  // Also enables the `runner` adapter: gather-only search over the runner's investment portfolio.
  // The runner publishes no port of its own — this proxy is its only entry, so no password.
  RUNNER_URL: z.string().url().optional(), // e.g. http://brain-runner:8766

  // obsidian — point at the Local REST API plugin of an Obsidian you already run.
  // Defaults to a local desktop instance; override for a remote/headless node.
  OBSIDIAN_API_URL: z.string().url().default('http://127.0.0.1:27123'),
  OBSIDIAN_API_KEY: z.string().optional(),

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

  // daily digest — POST a factual agenda digest to a ntfy topic every day at DIGEST_TIME
  // (container-local time). The scheduler is a no-op unless NTFY_URL is set.
  NTFY_URL: z.string().url().optional(), // full topic URL, e.g. https://ntfy.example.com/brain
  NTFY_TOKEN: z.string().optional(), // ntfy access token, if the topic is protected
  DIGEST_TIME: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'DIGEST_TIME must be HH:MM')
    .default('07:30'),

  // managed connection scope (stdio only) — comma-separated topic slugs; this connection then sees
  // only those subtrees and the sources they route. The http transport takes the scope from the
  // `topic_scope` claim of each bearer token instead.
  TOPIC_SCOPE: z.string().optional(),
  // http fallback for IdPs whose ACCESS tokens can't carry custom claims (e.g. Pocket ID): map the
  // token's client identity → scope. The client id is matched in `aud` (plain login tokens) and in
  // the RFC 9068 `client_id` / OIDC `azp` claims (RFC 8707 resource-audienced tokens, where aud is
  // the resource URL for every client). JSON object, e.g. {"work-client-id":"work"}. A
  // `topic_scope` claim, when present, still wins.
  TOPIC_SCOPE_BY_AUDIENCE: z.string().optional(),

  // storage
  DATA_DIR: z.string().default('./data'),
  VAULT_PRIVATE_PREFIX: z.string().default('_Private/'),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export type Config = z.infer<typeof schema>;

/**
 * Parse TOPIC_SCOPE_BY_AUDIENCE: a JSON object mapping token audience (client id) → comma-separated
 * topic slugs. Throws a clear error on any other shape so a typo surfaces at startup, not as a
 * silently unscoped connection.
 */
export function parseScopeByAudience(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('TOPIC_SCOPE_BY_AUDIENCE must be valid JSON, e.g. {"work-client-id":"work"}');
  }
  const result = z.record(z.string()).safeParse(parsed);
  if (!result.success) {
    throw new Error('TOPIC_SCOPE_BY_AUDIENCE must map audience strings to topic-slug strings');
  }
  return result.data;
}

/** Whether each adapter has enough config to be constructed. */
export interface AdapterAvailability {
  obsidian: boolean;
  paperless: boolean;
  github: boolean;
  immich: boolean;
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
  parseScopeByAudience(config.TOPIC_SCOPE_BY_AUDIENCE); // fail fast on malformed JSON
  if (config.OAUTH_ISSUER && !config.OAUTH_RESOURCE) {
    throw new Error('OAUTH_RESOURCE (this server\'s canonical https URL) is required when OAUTH_ISSUER is set');
  }

  const available: AdapterAvailability = {
    obsidian: Boolean(config.OBSIDIAN_API_URL && config.OBSIDIAN_API_KEY),
    paperless: Boolean(config.PAPERLESS_URL && config.PAPERLESS_TOKEN),
    github: Boolean(config.GITHUB_PAT && config.GITHUB_OWNER),
    immich: Boolean(config.IMMICH_API_URL && config.IMMICH_API_KEY),
    runner: Boolean(config.RUNNER_URL),
  };

  return { config, available };
}
