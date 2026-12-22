import type { Job, JobResult } from './types.js';
import { hasBrainMcp, runClaude, writeBrainMcpConfig } from '../claude.js';
import type { ClaudeAuth } from '../claude.js';
import { notify } from '../scheduler.js';
import type { RunnerConfig } from '../config.js';
import { languageName, pick, type Lang } from '../lang.js';

/**
 * Job #2: the enriched daily recap — the "external agentic runtime firing daily_briefing"
 * that brain-mcp's design always assumed. Claude connects to the brain over MCP (bearer-
 * gated /mcp), walks the agenda with the brain's own tools, and the result is pushed to
 * ntfy. Supersedes brain-mcp's factual digest summary (which BRIEFING_TIME switches off); the
 * digest's delayed per-item reminders for timed items stay brain-mcp's job.
 *
 * Dormant until BRAIN_MCP_URL + BRAIN_MCP_TOKEN are configured — a dormant run reports
 * ok with a clear message instead of counting as a failure.
 *
 * ponytail: instructions are inlined here instead of firing the server's daily_briefing
 *   prompt — slash-command-in--p is unverified and slash commands are disabled in our
 *   headless isolation flags. Same spirit, one fewer unknown; revisit if the server
 *   prompt and this drift.
 */

const briefingPrompt = (lang: Lang): string => `You are connected to the user's second-brain MCP server (tools prefixed mcp__brain__).
Produce today's daily briefing:
1. Call get_agenda to fetch upcoming/overdue items.
2. For each item, when a source note exists, use get_note (and get_related when useful) to pull the one or two details that make the item actionable.
3. Write a compact briefing in ${languageName(lang)}: overdue items first, then today's (with times), then the days ahead. One line per item with its crucial context. If the agenda is empty, say so in one friendly line.
Rules: never invent items; include no credentials or tokens; output ONLY the briefing text as plain text suitable for a phone push notification — no markdown headers, no preamble.`;

/**
 * The three READ tools the prompt uses. The run reads note text, so it holds no write tool (and,
 * by runClaude's default, no built-in file tool): nothing a note says can make it change anything.
 */
export const BRIEFING_TOOLS = 'mcp__brain__get_agenda,mcp__brain__get_note,mcp__brain__get_related';

export function dailyBriefingJob(cfg: RunnerConfig, auth: ClaudeAuth): Job {
  return {
    id: 'daily-briefing',
    description: `enriched agenda → ntfy push · daily ${cfg.BRIEFING_TIME}`,
    intervalMinutes: 24 * 60, // fallback cadence; atTime drives the schedule
    jitterMinutes: 0,
    atTime: cfg.BRIEFING_TIME,
    async run(): Promise<JobResult> {
      if (!hasBrainMcp(cfg)) {
        return {
          ok: true,
          items: 0,
          message: 'dormant — set BRAIN_MCP_CLIENT_ID/SECRET/ISSUER (or a static BRAIN_MCP_TOKEN)',
        };
      }
      if (!cfg.NTFY_URL) {
        return { ok: true, items: 0, message: 'dormant — set NTFY_URL (nowhere to push the briefing)' };
      }

      const briefing = await runClaude(briefingPrompt(cfg.APP_LANGUAGE), cfg, auth, 300_000, {
        mcpConfigPath: await writeBrainMcpConfig(cfg),
        allowedTools: BRIEFING_TOOLS,
      });

      const today = new Date().toISOString().slice(0, 10);
      await notify(
        { url: cfg.NTFY_URL, token: cfg.NTFY_TOKEN },
        `${pick(cfg.APP_LANGUAGE, 'Briefing du', 'Briefing for')} ${today}`,
        briefing,
        fetch,
        'brain,sunrise',
      );
      return { ok: true, items: 1 };
    },
  };
}
