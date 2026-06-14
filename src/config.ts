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
  MCP_HTTP_TOKEN: z.string().optional(),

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

  // storage
  DATA_DIR: z.string().default('./data'),
  VAULT_PRIVATE_PREFIX: z.string().default('_Private/'),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export type Config = z.infer<typeof schema>;

/** Whether each adapter has enough config to be constructed. */
export interface AdapterAvailability {
  obsidian: boolean;
  paperless: boolean;
  github: boolean;
}

export interface LoadedConfig {
  config: Config;
  available: AdapterAvailability;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const config = parsed.data;

  if (config.MCP_TRANSPORT === 'http' && !config.MCP_HTTP_TOKEN) {
    throw new Error('MCP_HTTP_TOKEN is required when MCP_TRANSPORT=http');
  }

  const available: AdapterAvailability = {
    obsidian: Boolean(config.OBSIDIAN_API_URL && config.OBSIDIAN_API_KEY),
    paperless: Boolean(config.PAPERLESS_URL && config.PAPERLESS_TOKEN),
    github: Boolean(config.GITHUB_PAT && config.GITHUB_OWNER),
  };

  return { config, available };
}
