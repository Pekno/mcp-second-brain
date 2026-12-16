import type { RunnerConfig } from './config.js';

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
  if (!res.ok) throw new Error(`brain ${name} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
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
