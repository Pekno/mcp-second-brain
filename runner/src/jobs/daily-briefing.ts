import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Job, JobResult } from './types.js';
import { runClaude } from '../claude.js';
import type { ClaudeAuth } from '../claude.js';
import { notify } from '../scheduler.js';
import type { RunnerConfig } from '../config.js';

/**
 * Job #2: the enriched daily recap — the "external agentic runtime firing daily_briefing"
 * that brain-mcp's design always assumed. Claude connects to the brain over MCP (bearer-
 * gated /mcp), walks the agenda with the brain's own tools, and the result is pushed to
 * ntfy. Complements (does not replace) brain-mcp's factual digest.
 *
 * Dormant until BRAIN_MCP_URL + BRAIN_MCP_TOKEN are configured — a dormant run reports
 * ok with a clear message instead of counting as a failure.
 *
 * ponytail: instructions are inlined here instead of firing the server's daily_briefing
 *   prompt — slash-command-in--p is unverified and slash commands are disabled in our
 *   headless isolation flags. Same spirit, one fewer unknown; revisit if the server
 *   prompt and this drift.
 */

const BRIEFING_PROMPT = `You are connected to the user's second-brain MCP server (tools prefixed mcp__brain__).
Produce today's daily briefing:
1. Call get_agenda to fetch upcoming/overdue items.
2. For each item, when a source note exists, use get_note (and get_related when useful) to pull the one or two details that make the item actionable.
3. Write a compact briefing in French: overdue items first, then today's (with times), then the days ahead. One line per item with its crucial context. If the agenda is empty, say so in one friendly line.
Rules: never invent items; include no credentials or tokens; output ONLY the briefing text as plain text suitable for a phone push notification — no markdown headers, no preamble.`;

export function dailyBriefingJob(cfg: RunnerConfig, auth: ClaudeAuth): Job {
  return {
    id: 'daily-briefing',
    description: `enriched agenda → ntfy push · daily ${cfg.BRIEFING_TIME}`,
    intervalMinutes: 24 * 60, // fallback cadence; atTime drives the schedule
    jitterMinutes: 0,
    atTime: cfg.BRIEFING_TIME,
    async run(): Promise<JobResult> {
      if (!cfg.BRAIN_MCP_URL || !cfg.BRAIN_MCP_TOKEN) {
        return { ok: true, items: 0, message: 'dormant — set BRAIN_MCP_URL and BRAIN_MCP_TOKEN' };
      }
      if (!cfg.NTFY_URL) {
        return { ok: true, items: 0, message: 'dormant — set NTFY_URL (nowhere to push the briefing)' };
      }

      // MCP config on the state volume (holds the bearer, like the other credentials there).
      const mcpConfigPath = path.join(cfg.STATE_DIR, 'brain-mcp.json');
      await fs.writeFile(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            brain: {
              type: 'http',
              url: cfg.BRAIN_MCP_URL,
              headers: { Authorization: `Bearer ${cfg.BRAIN_MCP_TOKEN}` },
            },
          },
        }),
        { mode: 0o600 },
      );

      const briefing = await runClaude(BRIEFING_PROMPT, cfg, auth, 300_000, {
        mcpConfigPath,
        allowedTools: 'mcp__brain__*',
      });

      const today = new Date().toISOString().slice(0, 10);
      await notify(
        { url: cfg.NTFY_URL, token: cfg.NTFY_TOKEN },
        `Briefing du ${today}`,
        briefing,
        fetch,
        'brain,sunrise',
      );
      return { ok: true, items: 1 };
    },
  };
}
