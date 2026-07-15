import { describe, expect, it } from 'vitest';
import { dailyBriefingJob } from '../src/jobs/daily-briefing.js';
import { loadConfig } from '../src/config.js';
import { ClaudeAuth } from '../src/claude.js';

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
    const result = await dailyBriefingJob(cfg, new ClaudeAuth(cfg.STATE_DIR)).run();
    expect(result.ok).toBe(true);
    expect(result.items).toBe(0);
    expect(result.message).toContain('dormant');
  });

  it('also dormant without NTFY_URL even when MCP is configured', async () => {
    const cfg = loadConfig({
      ...baseEnv,
      BRAIN_MCP_URL: 'http://brain-mcp:8765/mcp',
      BRAIN_MCP_TOKEN: 't',
    } as NodeJS.ProcessEnv);
    const result = await dailyBriefingJob(cfg, new ClaudeAuth(cfg.STATE_DIR)).run();
    expect(result.ok).toBe(true);
    expect(result.message).toContain('NTFY_URL');
  });

  it('rejects a malformed BRIEFING_TIME at config load', () => {
    expect(() => loadConfig({ ...baseEnv, BRIEFING_TIME: '25:99' } as NodeJS.ProcessEnv)).toThrow(
      'BRIEFING_TIME',
    );
  });
});
