import { promises as fs } from 'node:fs';
import path from 'node:path';
import { stringify as yamlStringify } from 'yaml';
import type { Job, JobResult } from './types.js';
import { hasBrainMcp, runClaude, writeBrainMcpConfig } from '../claude.js';
import type { ClaudeAuth, RunClaudeOptions } from '../claude.js';
import { folderTags } from '../note.js';
import { notify } from '../scheduler.js';
import { composePortfolioJson } from '../portfolio.js';
import type { RunnerDb, Snapshot } from '../db.js';
import type { VaultClient } from '../vault.js';
import type { RunnerConfig } from '../config.js';
import { log } from '../log.js';

/**
 * Job #3: the daily investment audit — claude-pea moved in-house. Claude collects the
 * day's facts itself (WebSearch/WebFetch ride Anthropic's infra, so Yahoo/Reddit don't
 * 403 the container IP), analyzes them against the portfolio derived from the runner DB,
 * and writes data/ + reports/ into a work dir on the state volume (past reports feed the
 * prompt's continuity step). The report lands in the vault as a conventions note; each
 * "ok" quote is snapshotted into the DB for the dashboard's value-over-time chart.
 */

/** Quote entries of the day's data JSON that are snapshot-worthy (sourced, priced). */
export function snapshotsFromData(raw: string, date: string): Snapshot[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const quotes = (parsed as { quotes?: Record<string, unknown> }).quotes ?? {};
  const snapshots: Snapshot[] = [];
  for (const [ticker, q] of Object.entries(quotes)) {
    const quote = q as { price?: unknown; currency?: unknown; source?: unknown; status?: unknown };
    if (typeof quote.price !== 'number' || quote.status === 'indisponible') continue;
    snapshots.push({
      date,
      ticker,
      price: quote.price,
      currency: typeof quote.currency === 'string' ? quote.currency : 'EUR',
      source: typeof quote.source === 'string' ? quote.source : '',
    });
  }
  return snapshots;
}

/** Section 1 of a report (Resume executif, <=5 lines) — surfaced under the dashboard's value chart. */
export function summaryFromReport(report: string): string {
  const lines = report.split('\n');
  const start = lines.findIndex((l) => /r[eé]sum[eé] ex[eé]cutif/i.test(l));
  if (start === -1) return '';
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line) || /^\s*\**\s*2[.)]\s/.test(line)) break; // next section
    const t = line.trim();
    if (t) body.push(t);
    if (body.length >= 6) break;
  }
  return body.join('\n');
}

/**
 * The ntfy push: the executive summary only — the same text as the dashboard's "Audit summary"
 * card; the full report is read in the vault. A report missing its section 1 pushes a pointer to
 * the note rather than the whole report.
 */
export function auditPushBody(summary: string, notePath: string): string {
  return summary || `Résumé exécutif introuvable — rapport complet dans le vault : ${notePath}`;
}

/** Topic stamped into each report's `domain:` — a fixed taxonomy slug, not deploy config. */
export const INVEST_TOPIC = 'finance/investissement/audits';

/** Conventions frontmatter + the report body — mirror of note.ts composeNote for reports. */
export function composeReportNote(report: string, date: string, topicSlug: string, folder: string): string {
  const frontmatter = yamlStringify({
    domain: [topicSlug],
    type: 'report',
    status: 'active',
    created: date,
    'agent-generated': true,
    tags: folderTags(folder),
  }).trimEnd();
  return `---\n${frontmatter}\n---\n\n${report.trim()}\n`;
}

const AUDIT_TOOLS = 'Read,Write,Glob,WebSearch,WebFetch';

/**
 * The audit run's tool surface. It reads the open web, so its file tools are confined to the work
 * dir (`restricted`): nothing it fetches can make it read the Claude/Instagram/brain token files
 * that sit one level up on the state volume. Brain tools: lookup + watchlist upsert only.
 */
export function auditClaudeOptions(workDir: string, brainMcp?: string): RunClaudeOptions {
  return {
    cwd: workDir,
    restricted: true,
    tools: AUDIT_TOOLS,
    mcpConfigPath: brainMcp,
    allowedTools:
      AUDIT_TOOLS + (brainMcp ? ',mcp__brain__lookup_instrument,mcp__brain__upsert_instrument' : ''),
  };
}

export function investmentAuditJob(
  cfg: RunnerConfig,
  vault: VaultClient,
  auth: ClaudeAuth,
  db: RunnerDb,
): Job {
  return {
    id: 'investment-audit',
    description: `audit portefeuille → note vault · weekdays ${cfg.INVEST_TIME}`,
    intervalMinutes: 24 * 60, // fallback cadence; atTime drives the schedule
    jitterMinutes: 0,
    atTime: cfg.INVEST_TIME,
    async run(): Promise<JobResult> {
      const now = new Date();
      const day = now.getDay();
      if (day === 0 || day === 6) {
        return { ok: true, items: 0, message: 'weekend — marchés fermés, pas d’audit' };
      }
      const portfolio = composePortfolioJson(db);
      const held = (portfolio.positions as Array<{ detenu: boolean }>).filter((p) => p.detenu);
      if (held.length === 0) {
        return {
          ok: true,
          items: 0,
          message: 'dormant — no held positions; add transactions on the /portfolio page',
        };
      }

      const workDir = path.join(cfg.STATE_DIR, 'invest');
      await fs.mkdir(path.join(workDir, 'data'), { recursive: true });
      await fs.mkdir(path.join(workDir, 'reports'), { recursive: true });
      await fs.writeFile(path.join(workDir, 'portfolio.json'), JSON.stringify(portfolio, null, 2), 'utf8');

      const prompt = await fs.readFile(path.resolve('prompts/investment-audit.md'), 'utf8');
      // With /mcp wired, the agent registers verified watchlist pistes itself and keeps their
      // memory (thesis, entry condition, review deadline) on the line via upsert_instrument's
      // watch_note — watchlist-only writes; ledger writes stay human-gated. Without it, the
      // prompt falls back to emitting a copy-paste registration block.
      // Registration is an ENHANCEMENT, never a precondition: the report is this job's output, so a
      // /mcp that is unconfigured — or configured but refusing to mint a token — degrades the run
      // instead of failing it. (Job #2 is the opposite: there, MCP *is* the job.)
      let brainMcp: string | undefined;
      // Degraded-but-ok findings a human must fix — the scheduler pushes them (alerts.ts).
      const warnings: string[] = [];
      if (hasBrainMcp(cfg)) {
        try {
          brainMcp = await writeBrainMcpConfig(cfg);
        } catch (e) {
          const error = (e as Error).message.slice(0, 300);
          log.warn('brain /mcp token failed — audit continues, pistes not registered', { error });
          warnings.push(`brain /mcp token refused — pistes not registered this run: ${error}`);
        }
      } else {
        // Nothing is registered and no thesis survives to the next run, which looks like the agent
        // ignoring its own watchlist. Say so.
        log.warn('audit running without /mcp — set BRAIN_MCP_CLIENT_ID/SECRET/ISSUER to register pistes and keep watch notes');
      }
      // 30 min: agent-side web collection + analysis is by far the runner's longest run.
      await runClaude(prompt, cfg, auth, 1_800_000, auditClaudeOptions(workDir, brainMcp));

      const today = now.toISOString().slice(0, 10);
      const dataRaw = await fs
        .readFile(path.join(workDir, 'data', `${today}.json`), 'utf8')
        .catch(() => '');
      const snapshots = snapshotsFromData(dataRaw, today);
      for (const s of snapshots) db.upsertSnapshot(s);
      log.info('quotes snapshotted', { count: snapshots.length });

      let report: string;
      try {
        report = await fs.readFile(path.join(workDir, 'reports', `${today}.md`), 'utf8');
      } catch {
        return { ok: false, items: 0, message: `claude run produced no reports/${today}.md`, warnings };
      }

      const summary = summaryFromReport(report);
      if (summary) db.setSetting('audit_summary', JSON.stringify({ date: today, text: summary }));

      // Deliberate clobber: a same-day "Run now" replaces the day's report.
      const notePath = `${cfg.INVEST_VAULT_FOLDER}/${today}_audit.md`;
      try {
        await vault.putNote(notePath, composeReportNote(report, today, INVEST_TOPIC, cfg.INVEST_VAULT_FOLDER));
      } catch (e) {
        // Bare "fetch failed" here reads as if the whole audit died, when in fact the expensive
        // part succeeded and only the delivery failed. Name the endpoint and where the report is.
        throw new Error(
          `vault write failed for ${notePath} (${(e as Error).message}) — the report IS written, ` +
            `at ${path.join(workDir, 'reports', `${today}.md`)}; check the Obsidian Local REST API is reachable`,
        );
      }
      log.info('audit note written', { note: notePath });
      const pushFailed = await notify(
        { url: cfg.NTFY_URL, token: cfg.NTFY_TOKEN },
        `Audit portefeuille — ${today}`,
        auditPushBody(summary, notePath),
        fetch,
        'brain,chart_with_upwards_trend',
      );
      // The push is how the summary reaches the phone: a refused one must not pass as a clean run.
      if (pushFailed) warnings.push(`report push to ntfy failed (${pushFailed}) — the note is in the vault: ${notePath}`);
      return { ok: true, items: 1, notes: [notePath], ...(warnings.length > 0 && { warnings }) };
    },
  };
}
