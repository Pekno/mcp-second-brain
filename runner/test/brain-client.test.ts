import { describe, expect, it } from 'vitest';
import { BrainToolError, callBrainTool, openBrain } from '../src/brain-client.js';

const cfg = { BRAIN_MCP_URL: 'http://brain:8765/mcp' };

function stub(res: Response) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return res;
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}

describe('callBrainTool', () => {
  it('POSTs a JSON-RPC tools/call with the bearer and returns structuredContent', async () => {
    const { seen, fetchImpl } = stub(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { path: 'a.md' } } })));
    expect(await callBrainTool(cfg, 'tok', 'create_note', { title: 't' }, fetchImpl)).toEqual({ path: 'a.md' });
    expect(seen[0]!.url).toBe('http://brain:8765/mcp');
    expect(seen[0]!.init.method).toBe('POST');
    expect(seen[0]!.init.headers).toEqual({
      Authorization: 'Bearer tok',
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    });
    expect(JSON.parse(String(seen[0]!.init.body))).toMatchObject({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'create_note', arguments: { title: 't' } },
    });
  });

  it('an isError result throws with the code, the tool and the brain message', async () => {
    const body = { result: { isError: true, structuredContent: { code: 'target_exists', message: 'already there' } } };
    const err = await callBrainTool(cfg, 'tok', 'create_note', {}, stub(new Response(JSON.stringify(body))).fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(BrainToolError);
    expect(err.code).toBe('target_exists');
    expect(err.message).toContain('create_note');
    expect(err.message).toContain('already there');
  });

  it('adds the fix for scope_blocked and unknown_topic', async () => {
    for (const [code, hint] of [['scope_blocked', 'mcp:access'], ['unknown_topic', 'register the topic']]) {
      const body = { result: { isError: true, structuredContent: { code, message: 'm' } } };
      await expect(callBrainTool(cfg, 't', 'x', {}, stub(new Response(JSON.stringify(body))).fetchImpl)).rejects.toThrow(hint);
    }
  });

  it('a non-2xx throws with the status and never the token', async () => {
    const err = await callBrainTool(cfg, 'sekret', 'x', {}, stub(new Response('denied', { status: 401 })).fetchImpl).catch((e) => e);
    expect(err.message).toContain('401');
    expect(err.message).toContain('denied');
    expect(err.message).not.toContain('sekret');
  });

  it('a JSON-RPC error throws', async () => {
    const body = { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } };
    await expect(callBrainTool(cfg, 't', 'x', {}, stub(new Response(JSON.stringify(body))).fetchImpl)).rejects.toThrow('Method not found');
  });
});

describe('openBrain', () => {
  /** An IdP minting t1, t2, ...; /mcp rejects every token in `bad` with 401. */
  function idp(bad: string[]) {
    let minted = 0;
    const used: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (url.endsWith('/.well-known/openid-configuration')) return new Response(JSON.stringify({ token_endpoint: 'https://idp/token' }));
      if (url === 'https://idp/token') return new Response(JSON.stringify({ access_token: `t${++minted}` }));
      const auth = (init.headers as Record<string, string>).Authorization!.slice('Bearer '.length);
      used.push(auth);
      if (bad.includes(auth)) return new Response('expired', { status: 401 });
      return new Response(JSON.stringify({ result: { structuredContent: { ok: true } } }));
    }) as unknown as typeof fetch;
    return { fetchImpl, used };
  }
  const idpCfg = { ...cfg, STATE_DIR: '', BRAIN_MCP_TOKEN: '', BRAIN_MCP_CLIENT_ID: 'c', BRAIN_MCP_CLIENT_SECRET: 's', BRAIN_MCP_ISSUER: 'https://idp', BRAIN_MCP_RESOURCE: '' };

  it('a 401 re-mints once and retries the call', async () => {
    const { fetchImpl, used } = idp(['t1']);
    const brain = await openBrain(idpCfg, fetchImpl);
    expect(await brain.call('x', {})).toEqual({ ok: true });
    expect(used).toEqual(['t1', 't2']);
    await brain.call('y', {});
    expect(used).toEqual(['t1', 't2', 't2']); // the fresh token is kept
  });

  it('a second 401 is an error', async () => {
    const { fetchImpl, used } = idp(['t1', 't2']);
    const brain = await openBrain(idpCfg, fetchImpl);
    await expect(brain.call('x', {})).rejects.toThrow('HTTP 401');
    expect(used).toEqual(['t1', 't2']);
  });
});
