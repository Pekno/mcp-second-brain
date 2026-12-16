import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { log } from './log.js';
import type { RunnerConfig } from './config.js';

const execFileP = promisify(execFile);

/**
 * Claude subscription auth + headless `claude -p` execution.
 *
 * Auth is the runner's one genuinely awkward problem: the CLI's OAuth is designed for an
 * interactive machine. The dashboard drives a browser PKCE flow instead — the user clicks
 * "Sign in with Claude", authorizes on claude.ai, and pastes back the one code Anthropic
 * displays (their OAuth client only registers localhost redirect URIs, so the container
 * can never receive the redirect itself; that single paste cannot be engineered away).
 *
 * ponytail: this PKCE flow (client id + endpoints) is the community-known one used by OSS
 *   tools, not a documented Anthropic API — if it breaks, the escape hatch is pasting a
 *   token from `claude setup-token` run on any machine (see saveManualToken).
 *
 * Billing stays on the subscription: ANTHROPIC_API_KEY never reaches the child (its env is an
 * allow-list, see childEnv), and `--bare` is never used (bare mode skips OAuth-token auth entirely).
 */

const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';
const OAUTH_TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
const OAUTH_REDIRECT_URI = 'https://console.anthropic.com/oauth/code/callback';
const OAUTH_SCOPES = 'org:create_api_key user:profile user:inference';

export interface StoredToken {
  accessToken: string;
  refreshToken?: string;
  obtainedAt: string;
  /** Epoch ms; absent for manually-pasted long-lived setup-token tokens. */
  expiresAt?: number;
}

export class ClaudeAuth {
  private readonly tokenFile: string;
  private pendingVerifier: string | null = null;

  constructor(
    stateDir: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.tokenFile = path.join(stateDir, 'claude-token.json');
  }

  async load(): Promise<StoredToken | null> {
    try {
      return JSON.parse(await fs.readFile(this.tokenFile, 'utf8')) as StoredToken;
    } catch {
      return null;
    }
  }

  private async save(token: StoredToken): Promise<void> {
    await fs.mkdir(path.dirname(this.tokenFile), { recursive: true });
    await fs.writeFile(this.tokenFile, JSON.stringify(token, null, 2), { mode: 0o600 });
  }

  /** Delete the stored token (dashboard "Sign out"). */
  async signOut(): Promise<void> {
    await fs.rm(this.tokenFile, { force: true });
  }

  /** Escape hatch: store a token generated elsewhere (`claude setup-token` — it's portable). */
  async saveManualToken(raw: string): Promise<void> {
    const accessToken = raw.trim();
    if (!/^sk-ant-[A-Za-z0-9_-]{10,}$/.test(accessToken)) {
      throw new Error('That does not look like a Claude OAuth token (expected sk-ant-…).');
    }
    await this.save({ accessToken, obtainedAt: new Date().toISOString() });
  }

  /** Step 1 of the sign-in pipeline: mint a PKCE pair and return the authorize URL. */
  startSignIn(): string {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    this.pendingVerifier = verifier;
    const params = new URLSearchParams({
      code: 'true',
      client_id: OAUTH_CLIENT_ID,
      response_type: 'code',
      redirect_uri: OAUTH_REDIRECT_URI,
      scope: OAUTH_SCOPES,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: verifier,
    });
    return `${OAUTH_AUTHORIZE_URL}?${params}`;
  }

  /** Step 2: exchange the pasted `code#state` for tokens and persist them. */
  async finishSignIn(pasted: string): Promise<void> {
    if (!this.pendingVerifier) throw new Error('No sign-in in progress — start again.');
    const [code, state] = pasted.trim().split('#');
    if (!code) throw new Error('Empty code.');
    const res = await this.fetchImpl(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        state: state ?? this.pendingVerifier,
        client_id: OAUTH_CLIENT_ID,
        redirect_uri: OAUTH_REDIRECT_URI,
        code_verifier: this.pendingVerifier,
      }),
    });
    if (!res.ok) throw new Error(`Token exchange failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
    this.pendingVerifier = null;
    await this.save({
      accessToken: data.access_token,
      ...(data.refresh_token !== undefined && { refreshToken: data.refresh_token }),
      obtainedAt: new Date().toISOString(),
      ...(data.expires_in !== undefined && { expiresAt: Date.now() + data.expires_in * 1000 }),
    });
  }

  /** Valid access token, refreshing first when one is stored and near expiry. Null = signed out. */
  async validToken(): Promise<string | null> {
    const stored = await this.load();
    if (!stored) return null;
    if (stored.expiresAt !== undefined && stored.expiresAt < Date.now() + 120_000) {
      if (!stored.refreshToken) return null;
      try {
        const res = await this.fetchImpl(OAUTH_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: stored.refreshToken,
            client_id: OAUTH_CLIENT_ID,
          }),
        });
        // Carry the provider's body: "HTTP 400" alone can't distinguish an expired/rotated
        // refresh token (invalid_grant → sign in again) from a malformed request (our bug).
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const data = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
        const next: StoredToken = {
          accessToken: data.access_token,
          refreshToken: data.refresh_token ?? stored.refreshToken,
          obtainedAt: new Date().toISOString(),
          ...(data.expires_in !== undefined && { expiresAt: Date.now() + data.expires_in * 1000 }),
        };
        await this.save(next);
        return next.accessToken;
      } catch (e) {
        log.warn('claude token refresh failed', { error: (e as Error).message });
        return null;
      }
    }
    return stored.accessToken;
  }
}

/**
 * Headless `claude -p` — port of the Python `run_claude`, retries and all. Isolation is
 * piecemeal (settings/MCP/skills off, neutral cwd) because `--bare` would kill OAuth auth.
 */
export interface RunClaudeOptions {
  /** Path to an MCP config JSON — with --strict-mcp-config, ONLY these servers load. */
  mcpConfigPath?: string;
  /** Tools the run may call without a prompt, e.g. "mcp__brain__get_note" — a headless run refuses any other MCP tool. */
  allowedTools?: string;
  /** Working directory for file-writing runs (default: neutral homedir, no CLAUDE.md discovery). */
  cwd?: string;
  /** Built-in tools the run keeps, e.g. "Read,Write". Default: none — a text-in/text-out call. */
  tools?: string;
  /** Confine the file tools to `cwd` (CLI `--restricted`) — for a run that works in a directory. */
  restricted?: boolean;
}

/**
 * The CLI argument list. Least privilege by default: `--tools ""` unless the caller names tools,
 * because a bare headless run keeps the read-only built-ins (Read/Glob/Grep) — text injected
 * through a reel caption or a fetched page could then read the token files on the state volume.
 * Exported so tests pin each run's tool surface. Flags verified on CLI 2.1.326 (the pinned version).
 */
export function claudeArgs(prompt: string, model: string, opts: RunClaudeOptions = {}): string[] {
  const args = [
    '-p', prompt,
    '--output-format', 'json',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--tools', opts.tools ?? '',
  ];
  if (opts.restricted) args.push('--restricted');
  if (model) args.push('--model', model);
  if (opts.mcpConfigPath) args.push('--mcp-config', opts.mcpConfigPath);
  if (opts.allowedTools) args.push('--allowedTools', opts.allowedTools);
  return args;
}

/**
 * The child's WHOLE environment: OS basics plus the Claude token. An allow-list, because the
 * runner's own env holds the vault API key and the /mcp client secret, which no agent run needs.
 * It also keeps ANTHROPIC_API_KEY out — subscription billing, never the paid API.
 * shortcut: Linux names only (the runner ships as a container); add SystemRoot/USERPROFILE/APPDATA
 *   if it ever has to spawn the CLI on Windows.
 */
const CHILD_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TERM'];
export function childEnv(token: string, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CLAUDE_CODE_OAUTH_TOKEN: token };
  for (const key of CHILD_ENV_KEYS) {
    if (parent[key] !== undefined) env[key] = parent[key];
  }
  return env;
}

type BrainMcpConfig = Pick<
  RunnerConfig,
  | 'STATE_DIR'
  | 'BRAIN_MCP_URL'
  | 'BRAIN_MCP_TOKEN'
  | 'BRAIN_MCP_CLIENT_ID'
  | 'BRAIN_MCP_CLIENT_SECRET'
  | 'BRAIN_MCP_ISSUER'
  | 'BRAIN_MCP_RESOURCE'
>;

/** True when /mcp is reachable at all — either path configured. Jobs stay dormant otherwise. */
export function hasBrainMcp(cfg: BrainMcpConfig): boolean {
  const machine = Boolean(cfg.BRAIN_MCP_CLIENT_ID && cfg.BRAIN_MCP_CLIENT_SECRET && cfg.BRAIN_MCP_ISSUER);
  return Boolean(cfg.BRAIN_MCP_URL) && (machine || Boolean(cfg.BRAIN_MCP_TOKEN));
}

/**
 * A bearer for /mcp: minted fresh via client_credentials when those keys are set, else the static
 * BRAIN_MCP_TOKEN. Minting per run is the point — an access token expires within the hour, so a
 * pasted one would 401 every night after the first.
 */
export async function brainMcpToken(cfg: BrainMcpConfig, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!cfg.BRAIN_MCP_CLIENT_ID || !cfg.BRAIN_MCP_CLIENT_SECRET || !cfg.BRAIN_MCP_ISSUER) {
    return cfg.BRAIN_MCP_TOKEN;
  }
  const metaUrl = `${cfg.BRAIN_MCP_ISSUER.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const metaRes = await fetchImpl(metaUrl);
  if (!metaRes.ok) throw new Error(`OIDC discovery failed (${metaRes.status}) at ${metaUrl}`);
  const { token_endpoint: tokenEndpoint } = (await metaRes.json()) as { token_endpoint?: string };
  if (!tokenEndpoint) throw new Error(`OIDC metadata at ${metaUrl} has no token_endpoint`);

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: cfg.BRAIN_MCP_CLIENT_ID,
    client_secret: cfg.BRAIN_MCP_CLIENT_SECRET,
  });
  // Audience binding: without it the brain rejects the token when OAUTH_AUDIENCE lists its resource URL.
  if (cfg.BRAIN_MCP_RESOURCE) body.set('resource', cfg.BRAIN_MCP_RESOURCE);
  const res = await fetchImpl(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    // The IdP's error body names the cause (grant not enabled, bad secret, unknown resource) — but
    // never let the secret we just sent ride along into the logs.
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`client_credentials token request failed (${res.status}): ${detail}`);
  }
  const { access_token: accessToken } = (await res.json()) as { access_token?: string };
  if (!accessToken) throw new Error('client_credentials response carried no access_token');
  log.info('brain /mcp token minted', { clientId: cfg.BRAIN_MCP_CLIENT_ID });
  return accessToken;
}

/** Write the brain /mcp client config (holds the bearer, like the other credentials on the state volume); returns its path. */
export async function writeBrainMcpConfig(
  cfg: BrainMcpConfig,
  fetchImpl: typeof fetch = fetch,
  mintedToken?: string,
): Promise<string> {
  const token = mintedToken ?? (await brainMcpToken(cfg, fetchImpl));
  const mcpConfigPath = path.join(cfg.STATE_DIR, 'brain-mcp.json');
  await fs.writeFile(
    mcpConfigPath,
    JSON.stringify({
      mcpServers: {
        brain: {
          type: 'http',
          url: cfg.BRAIN_MCP_URL,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    }),
    { mode: 0o600 },
  );
  return mcpConfigPath;
}

/** What a run spent. `costUsd` is the CLI's API-list-price estimate: notional on a subscription. */
export interface ClaudeUsage {
  calls: number;
  turns: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

export const emptyUsage = (): ClaudeUsage => ({ calls: 0, turns: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 });

/**
 * Usage meters, nested: a job run holds one, a reel inside it another, and every claude call adds
 * to all of them. Async-scoped so no job signature has to carry a meter through.
 */
const meters = new AsyncLocalStorage<ClaudeUsage[]>();

/** Run `fn` with `usage` collecting every claude call inside it — filled in even when `fn` throws. */
export function withUsage<T>(usage: ClaudeUsage, fn: () => Promise<T>): Promise<T> {
  return meters.run([...(meters.getStore() ?? []), usage], fn);
}

/** Add one call's usage to every meter open around the caller. Exported for tests. */
export function addUsage(u: ClaudeUsage): void {
  for (const m of meters.getStore() ?? []) {
    m.calls += u.calls;
    m.turns += u.turns;
    m.tokensIn += u.tokensIn;
    m.tokensOut += u.tokensOut;
    m.costUsd += u.costUsd;
  }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * The CLI's `--output-format json` result (fields checked on 2.1.326): `result` is the final text,
 * `is_error` flags a failed run, `modelUsage` has per-model tokens (helper models included, which
 * `usage` leaves out). Not JSON, or another shape: the whole stdout is the text, with no usage —
 * so a CLI that changes its output degrades to the old text mode instead of failing every run.
 */
export function parseClaudeOutput(stdout: string): { text: string; isError: boolean; usage?: ClaudeUsage } {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return { text: stdout.trim(), isError: false };
  }
  if (!j || typeof j !== 'object' || j.type !== 'result') return { text: stdout.trim(), isError: false };
  const models = Object.values((j.modelUsage ?? {}) as Record<string, Record<string, unknown>>);
  const u = (j.usage ?? {}) as Record<string, unknown>;
  const tokensIn = models.length
    ? models.reduce((n, m) => n + num(m.inputTokens) + num(m.cacheReadInputTokens) + num(m.cacheCreationInputTokens), 0)
    : num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
  const tokensOut = models.length ? models.reduce((n, m) => n + num(m.outputTokens), 0) : num(u.output_tokens);
  return {
    text: typeof j.result === 'string' ? j.result.trim() : '',
    isError: j.is_error === true,
    usage: { calls: 1, turns: num(j.num_turns), tokensIn, tokensOut, costUsd: num(j.total_cost_usd) },
  };
}

/**
 * What actually went wrong, from a failed execFile. Both streams are included on purpose: the CLI
 * puts usage limits and auth failures on STDOUT, while STDERR carries benign warnings — so
 * preferring stderr (as this once did) reported "no stdin data received" and hid the real cause.
 */
export function describeClaudeFailure(
  err: { code?: number | string; killed?: boolean; stdout?: string; stderr?: string; message: string },
  timeoutMs: number,
): string {
  const status = err.killed
    ? `timed out after ${timeoutMs}ms`
    : err.code !== undefined
      ? `exit ${err.code}`
      : '';
  // A JSON stdout ends with the cause in `result`, past any useful truncation point: lift it out.
  const out = err.stdout ? parseClaudeOutput(err.stdout).text : '';
  const detail = [status, out, err.stderr?.trim()].filter(Boolean).join(' · ');
  return `claude failed: ${(detail || err.message).slice(0, 500)}`;
}

export async function runClaude(
  prompt: string,
  cfg: Pick<RunnerConfig, 'CLAUDE_BIN' | 'CLAUDE_MODEL' | 'CLAUDE_ATTEMPTS' | 'CLAUDE_BACKOFF_S'>,
  auth: ClaudeAuth,
  timeoutMs = 180_000,
  opts: RunClaudeOptions = {},
): Promise<string> {
  const token = await auth.validToken();
  if (!token) throw new Error('Not signed in to Claude — open the dashboard and sign in.');

  const args = claudeArgs(prompt, cfg.CLAUDE_MODEL, opts);
  const env = childEnv(token);

  let lastErr = '';
  for (let attempt = 1; attempt <= cfg.CLAUDE_ATTEMPTS; attempt++) {
    try {
      const run = execFileP(cfg.CLAUDE_BIN, args, {
        env,
        cwd: opts.cwd ?? os.homedir(), // neutral cwd by default: no CLAUDE.md auto-discovery
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        encoding: 'utf8',
      });
      // Nothing is ever piped in (the prompt rides on -p), so close stdin instead of leaving the
      // CLI to wait 3s and warn about it on every single run.
      run.child.stdin?.end();
      const { stdout } = await run;
      const out = parseClaudeOutput(stdout);
      if (out.usage) addUsage(out.usage);
      if (out.isError) lastErr = `claude reported an error: ${out.text.slice(0, 500)}`;
      else if (out.text) return out.text;
      else lastErr = 'claude exited 0 with empty output';
    } catch (e) {
      const err = e as Parameters<typeof describeClaudeFailure>[0];
      const spent = err.stdout ? parseClaudeOutput(err.stdout).usage : undefined;
      if (spent) addUsage(spent);
      lastErr = describeClaudeFailure(err, timeoutMs);
    }
    if (attempt < cfg.CLAUDE_ATTEMPTS) {
      const backoffMs = cfg.CLAUDE_BACKOFF_S * 1000 * 2 ** (attempt - 1);
      log.warn('claude attempt failed, retrying', { attempt, backoffMs, error: lastErr });
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
  throw new Error(lastErr);
}
