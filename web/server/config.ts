import { z } from 'zod';

// Same env names as the brain where the meaning is the same, so moving the keys is a copy.
const schema = z.object({
  // IdP issuer — authorize/token endpoints come from its discovery document. https only (the sign-in and
  // the tokens go through it), except a loopback address for local development and tests.
  OAUTH_ISSUER: z
    .string()
    .url()
    .refine((u) => /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(u), 'OAUTH_ISSUER must be an https URL'),
  OAUTH_RESOURCE: z.string().url(), // the brain's canonical https URL (…/mcp): RFC 8707 resource + the public origin of /ui
  OAUTH_AUDIENCE: z.string().optional(), // comma list; the client-id entries are the clients the browser may sign in as (first = default)
  OAUTH_JWKS_URI: z.string().url().optional(), // override discovery's jwks_uri
  BRAIN_URL: z.string().url(), // internal address of the brain, e.g. http://brain-mcp:8765
  RUNNER_URL: z.string().url().optional(), // internal address of the runner console; unset = no /ui/runner
  WEB_PORT: z.coerce.number().int().min(0).max(65535).default(8780),
  WEB_DIST: z.string().min(1).default('dist'), // the built app (Vite output)
  APP_LANGUAGE: z.enum(['fr', 'en']).default('en'), // the app's language, the same key as the brain and runner
});

export interface WebConfig {
  issuer: string;
  resource: string;
  jwksUri?: string;
  clientIds: string[];
  /** Public origin browsers use (from OAUTH_RESOURCE): CSRF origin check, cookie `Secure`, callback. */
  origin: string;
  redirectUri: string;
  brainUrl: string;
  runnerUrl?: string;
  port: number;
  webDist: string;
  lang: 'fr' | 'en';
}

export function loadWebConfig(env: NodeJS.ProcessEnv): WebConfig {
  // Compose passes unset keys as empty strings.
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const r = schema.safeParse(clean);
  if (!r.success) {
    throw new Error(`invalid configuration: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const e = r.data;
  // A URL-shaped audience (the RFC 8707 default) can't start an authorize flow: only client ids count.
  const clientIds = (e.OAUTH_AUDIENCE ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter((a) => a && !a.includes('://'));
  if (clientIds.length === 0) throw new Error('invalid configuration: OAUTH_AUDIENCE needs at least one client id (not a URL)');
  const origin = new URL(e.OAUTH_RESOURCE).origin;
  return {
    issuer: e.OAUTH_ISSUER,
    resource: e.OAUTH_RESOURCE,
    jwksUri: e.OAUTH_JWKS_URI,
    clientIds,
    origin,
    redirectUri: `${origin}/ui/callback`,
    brainUrl: e.BRAIN_URL.replace(/\/+$/, ''),
    runnerUrl: e.RUNNER_URL?.replace(/\/+$/, ''),
    port: e.WEB_PORT,
    webDist: e.WEB_DIST,
    lang: e.APP_LANGUAGE,
  };
}
