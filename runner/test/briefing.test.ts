import { describe, expect, it } from 'vitest';
import { dailyBriefingJob } from '../src/jobs/daily-briefing.js';
import { loadConfig } from '../src/config.js';
import { brainMcpToken, ClaudeAuth, describeClaudeFailure, hasBrainMcp } from '../src/claude.js';

const baseEnv = {
  OBSIDIAN_API_URL: 'https://vault.example:27124',
  OBSIDIAN_API_KEY: 'k',
  BRIEFING_TIME: '07:30',
};

describe('daily-briefing job', () => {
  it('is scheduled at BRIEFING_TIME', () => {
    const cfg = loadConfig(baseEnv as NodeJS.ProcessEnv);
    const job = dailyBriefingJob(cfg, new ClaudeAuth(cfg.STATE_DIR));
    expect(job.id).toBe('daily-briefing');
    expect(job.atTime).toBe('07:30');
  });

  it('runs dormant (ok, no failure alert) until the MCP bearer is configured', async () => {
    const cfg = loadConfig(baseEnv as NodeJS.ProcessEnv);
    // The URL needs no setting in-stack — credentials are all that's left to provision.
    expect(cfg.BRAIN_MCP_URL).toBe('http://brain-mcp:8765/mcp');
    const result = await dailyBriefingJob(cfg, new ClaudeAuth(cfg.STATE_DIR)).run();
    expect(result.ok).toBe(true);
    expect(result.items).toBe(0);
    expect(result.message).toContain('BRAIN_MCP_CLIENT_ID');
  });

  it('also dormant without NTFY_URL even when MCP is configured', async () => {
    // Only the bearer is set: the defaulted URL must be enough to consider MCP wired.
    const cfg = loadConfig({ ...baseEnv, BRAIN_MCP_TOKEN: 't' } as NodeJS.ProcessEnv);
    const result = await dailyBriefingJob(cfg, new ClaudeAuth(cfg.STATE_DIR)).run();
    expect(result.ok).toBe(true);
    expect(result.message).toContain('NTFY_URL');
  });

  it('mints a fresh client_credentials token bound to the brain resource', async () => {
    const machineEnv = {
      ...baseEnv,
      BRAIN_MCP_ISSUER: 'https://auth.example.com/',
      BRAIN_MCP_CLIENT_ID: 'runner-client',
      BRAIN_MCP_CLIENT_SECRET: 's3cret',
      BRAIN_MCP_RESOURCE: 'https://brain.example.com/mcp',
    };
    const cfg = loadConfig(machineEnv as NodeJS.ProcessEnv);
    expect(hasBrainMcp(cfg)).toBe(true); // no static token needed

    const calls: Array<{ url: string; body?: string }> = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body as string | undefined });
      const json = String(url).includes('.well-known')
        ? { token_endpoint: 'https://auth.example.com/api/oidc/token' }
        : { access_token: 'minted-jwt' };
      return { ok: true, json: async () => json } as Response;
    }) as unknown as typeof fetch;

    expect(await brainMcpToken(cfg, fetchImpl)).toBe('minted-jwt');
    expect(calls[0]?.url).toBe('https://auth.example.com/.well-known/openid-configuration'); // no double slash
    const sent = new URLSearchParams(calls[1]!.body!);
    expect(sent.get('grant_type')).toBe('client_credentials');
    expect(sent.get('client_id')).toBe('runner-client');
    // Audience binding: without `resource` the brain rejects the token (aud wouldn't match).
    expect(sent.get('resource')).toBe('https://brain.example.com/mcp');
  });

  it('falls back to the static token, and surfaces an IdP refusal without leaking the secret', async () => {
    const cfg = loadConfig({ ...baseEnv, BRAIN_MCP_TOKEN: 'static' } as NodeJS.ProcessEnv);
    const explodes = (() => {
      throw new Error('must not call the IdP without client credentials');
    }) as unknown as typeof fetch;
    expect(await brainMcpToken(cfg, explodes)).toBe('static');

    const refusing = loadConfig({
      ...baseEnv,
      BRAIN_MCP_ISSUER: 'https://auth.example.com',
      BRAIN_MCP_CLIENT_ID: 'runner-client',
      BRAIN_MCP_CLIENT_SECRET: 's3cret',
    } as NodeJS.ProcessEnv);
    const denies = (async (url: string | URL) =>
      String(url).includes('.well-known')
        ? ({ ok: true, json: async () => ({ token_endpoint: 'https://auth.example.com/api/oidc/token' }) } as Response)
        : ({ ok: false, status: 400, text: async () => '{"error":"unauthorized_client"}' } as Response)) as unknown as typeof fetch;
    await expect(brainMcpToken(refusing, denies)).rejects.toThrow(/unauthorized_client/);
    await expect(brainMcpToken(refusing, denies)).rejects.not.toThrow(/s3cret/);
  });

  it('reports the real claude failure instead of a benign stderr warning', () => {
    // The regression: a harmless stderr notice used to win over the actual cause on stdout.
    const msg = describeClaudeFailure(
      {
        code: 1,
        stdout: 'Claude usage limit reached. Your limit will reset at 3pm.',
        stderr: 'Warning: no stdin data received in 3s, proceeding without it.',
        message: 'Command failed',
      },
      1000,
    );
    expect(msg).toContain('exit 1');
    expect(msg).toContain('usage limit reached'); // the cause survives...
    expect(msg).toContain('no stdin data'); // ...alongside the warning, not replaced by it

    expect(describeClaudeFailure({ killed: true, message: 'Command failed' }, 1_800_000)).toContain(
      'timed out after 1800000ms',
    );
    // Nothing useful on either stream: fall back to the thrown message rather than an empty string.
    expect(describeClaudeFailure({ stdout: '', stderr: '  ', message: 'spawn ENOENT' }, 1000)).toBe(
      'claude failed: spawn ENOENT',
    );
  });

  it('rejects a malformed BRIEFING_TIME at config load', () => {
    expect(() => loadConfig({ ...baseEnv, BRIEFING_TIME: '25:99' } as NodeJS.ProcessEnv)).toThrow(
      'BRIEFING_TIME',
    );
  });
});
