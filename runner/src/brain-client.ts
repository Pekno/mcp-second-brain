import type { RunnerConfig } from './config.js';
import { brainMcpToken } from './claude.js';

/** A non-2xx from /mcp (a 401 means the token expired). */
export class BrainHttpError extends Error {
  constructor(
    readonly tool: string,
    readonly status: number,
    body: string,
  ) {
    super(`brain ${tool} failed: HTTP ${status} ${body.slice(0, 200)}`);
    this.name = 'BrainHttpError';
  }
}

/** A brain tool refusal (`isError` result): `code` is the brain's own error code. */
export class BrainToolError extends Error {
  constructor(
    readonly tool: string,
    readonly code: string,
    /** The brain's own message, without the runner's hint. */
    readonly detail: string,
  ) {
    super(
      `brain ${tool} failed (${code}): ${detail}` +
        (code === 'scope_blocked' ? " — the runner's IdP client must hold mcp:access or mcp:access:<root>" : '') +
        (code === 'unknown_topic' ? ' — register the topic in the brain first' : ''),
    );
    this.name = 'BrainToolError';
  }
}

let nextId = 1;

/**
 * One tool call over the brain's stateless JSON `/mcp` (no initialize needed): returns the tool's
 * `structuredContent`. Minimal on purpose, no MCP SDK. The token is only ever put in the header.
 */
export async function callBrainTool<T = Record<string, unknown>>(
  cfg: Pick<RunnerConfig, 'BRAIN_MCP_URL'>,
  token: string,
  name: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const res = await fetchImpl(cfg.BRAIN_MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  if (!res.ok) throw new BrainHttpError(name, res.status, text);
  let msg: {
    error?: { message?: string };
    result?: { isError?: boolean; structuredContent?: unknown };
  };
  try {
    msg = JSON.parse(text);
  } catch {
    throw new Error(`brain ${name} failed: non-JSON response ${text.slice(0, 200)}`);
  }
  if (msg.error) throw new Error(`brain ${name} failed: JSON-RPC error ${msg.error.message ?? text.slice(0, 200)}`);
  const sc = msg.result?.structuredContent;
  if (msg.result?.isError) {
    const e = (sc ?? {}) as { code?: string; message?: string };
    throw new BrainToolError(name, e.code ?? 'unknown', e.message ?? '');
  }
  return sc as T;
}

type BrainCfg = Parameters<typeof brainMcpToken>[0] & Pick<RunnerConfig, 'BRAIN_MCP_URL'>;

/**
 * A per-run brain handle: mints one token up front and reuses it. A long run (the audit's 30 min
 * Claude call) can outlive the token, so one 401 re-mints and retries the call once; a second 401 throws.
 */
export async function openBrain(cfg: BrainCfg, fetchImpl: typeof fetch = fetch) {
  let token = await brainMcpToken(cfg, fetchImpl);
  return {
    /** The token minted for this run, for writing the Claude run's MCP config. */
    get token(): string {
      return token;
    },
    async call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
      try {
        return await callBrainTool<T>(cfg, token, name, args, fetchImpl);
      } catch (e) {
        if (!(e instanceof BrainHttpError && e.status === 401)) throw e;
        token = await brainMcpToken(cfg, fetchImpl);
        return callBrainTool<T>(cfg, token, name, args, fetchImpl);
      }
    },
  };
}
