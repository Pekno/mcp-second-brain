import { z } from 'zod';

/**
 * Runner configuration — env-only, like the server (invariant #5: credentials never
 * live in code or the vault). Everything has a default except the Obsidian pair,
 * because without a vault endpoint the runner has nowhere to write.
 */
const schema = z.object({
  OBSIDIAN_API_URL: z.string().url(),
  OBSIDIAN_API_KEY: z.string().min(1),
  /** Vault folder notes land in (flat: `{folder}/{name}.md`, media in `{folder}/media/`). */
  VAULT_FOLDER: z.string().default('Bookmarks/Instagram'),
  /** Obsidian vault NAME (not path) — set it to make dashboard note links open via obsidian://. */
  OBSIDIAN_VAULT_NAME: z.string().default(''),
  /** Topic slug stamped into `domain:` frontmatter — must be registered via create_topic first. */
  TOPIC_SLUG: z.string().default('bookmarks/instagram'),
  STATE_DIR: z.string().default('/state'),
  MODELS_DIR: z.string().default('/models'),
  WHISPER_MODEL: z.string().default('small'),
  INTERVAL_MINUTES: z.coerce.number().int().positive().default(240),
  JITTER_MINUTES: z.coerce.number().int().nonnegative().default(60),
  SCAN_AMOUNT: z.coerce.number().int().positive().default(30),
  SCAN_MAX_PAGES: z.coerce.number().int().positive().default(40),
  DASHBOARD_PORT: z.coerce.number().int().positive().default(8766),
  /**
   * Credential-accepting endpoints (IG password, Claude code) refuse plain HTTP unless this
   * is set. The dashboard is reached only through brain-mcp's /ui/runner/ proxy, which
   * forwards x-forwarded-proto from the TLS front (NPM) — override only for a first-boot
   * setup while brain-mcp is still plain-HTTP LAN.
   */
  ALLOW_INSECURE_AUTH: z
    .string()
    .default('')
    .transform((v) => v === 'true' || v === '1'),
  CLAUDE_BIN: z.string().default('claude'),
  CLAUDE_MODEL: z.string().default(''),
  CLAUDE_ATTEMPTS: z.coerce.number().int().positive().default(3),
  CLAUDE_BACKOFF_S: z.coerce.number().positive().default(5),
  PYTHON_BIN: z.string().default('python3'),
  NTFY_URL: z.string().url().optional(),
  NTFY_TOKEN: z.string().default(''),
  /**
   * Where a run alert opens on tap. Empty = derived from BRAIN_MCP_RESOURCE (the brain's public
   * URL) + /ui/runner/ — the proxy that is the dashboard's only entry. Set it for a split deploy.
   */
  DASHBOARD_PUBLIC_URL: z.string().default(''),
  /** Daily enriched briefing (job #2). Empty = job not scheduled. Container-local HH:MM. */
  BRIEFING_TIME: z
    .string()
    .regex(/^([01]?\d|2[0-3]):[0-5]\d$/)
    .or(z.literal(''))
    .default(''),
  /**
   * brain-mcp's /mcp endpoint. Defaults to the compose service DNS name — the runner only ever
   * ships alongside it, so the one deployment that matters needs no config here. Override for a
   * split deployment.
   */
  BRAIN_MCP_URL: z.string().default('http://brain-mcp:8765/mcp'),
  /**
   * Static bearer for /mcp — the fallback path. Access tokens expire and nothing here refreshes
   * one, so prefer the client-credentials keys below for an unattended deployment; this stays for
   * a quick test or an IdP with no machine grant.
   */
  BRAIN_MCP_TOKEN: z.string().default(''),
  /**
   * OAuth client-credentials for /mcp — the unattended path: the runner mints a FRESH token per
   * run, so nothing expires between audits. Needs a dedicated IdP client with the grant enabled
   * (Pocket ID: "Client Credentials"). That client MUST hold an `mcp:access[:<root>]` scope or the
   * brain answers with an empty view; the `:<root>` form bounds what these agents see.
   */
  BRAIN_MCP_CLIENT_ID: z.string().default(''),
  BRAIN_MCP_CLIENT_SECRET: z.string().default(''),
  /** IdP issuer — the token endpoint is discovered from its OIDC metadata. */
  BRAIN_MCP_ISSUER: z.string().default(''),
  /**
   * RFC 8707 resource the token is audienced to. Must be the brain's OAUTH_RESOURCE (its PUBLIC
   * URL), which is not BRAIN_MCP_URL: the runner reaches the brain by its in-stack DNS name but
   * the token's `aud` must match what the brain validates.
   */
  BRAIN_MCP_RESOURCE: z.string().default(''),
  /** Daily investment audit (job #3). Empty = job not scheduled. Container-local HH:MM; weekends skip. */
  INVEST_TIME: z
    .string()
    .regex(/^([01]?\d|2[0-3]):[0-5]\d$/)
    .or(z.literal(''))
    .default(''),
  /** Vault folder the daily audit reports land in. */
  INVEST_VAULT_FOLDER: z.string().default('Finance/Investments'),
  /** Topic slug stamped into the reports' `domain:` frontmatter — register via create_topic. */
  INVEST_TOPIC_SLUG: z.string().default('finance/investments'),
  /**
   * Deterministic Yahoo quote poller (job #4): minutes between fetches, 0 = disabled.
   * On by default — it is free (no Claude) and dormant while no instrument has a
   * yahoo_symbol; the daily audit agent stays the fallback quote source.
   */
  QUOTES_INTERVAL_MINUTES: z.coerce.number().int().nonnegative().default(60),
});

export type RunnerConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid runner config: ${issues}`);
  }
  return parsed.data;
}
