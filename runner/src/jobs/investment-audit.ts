import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Job, JobResult } from './types.js';
import { hasBrainMcp, runClaude, writeBrainMcpConfig } from '../claude.js';
import { BrainToolError, openBrain } from '../brain-client.js';
import type { ClaudeAuth, RunClaudeOptions } from '../claude.js';
import { notify } from '../scheduler.js';
import { composePortfolioJson } from '../portfolio.js';
import type { RunnerDb } from '../db.js';
import type { VaultClient } from '../vault.js';
import type { RunnerConfig } from '../config.js';
import { pick, type Lang } from '../lang.js';
import { log } from '../log.js';

/**
 * Job #3: the daily investment audit — claude-pea moved in-house. Two Claude runs, so that no run
 * holds both the portfolio and a way to send it out (text planted in a web page could otherwise
 * have the agent post the portfolio to an address of its choosing):
 *   1. COLLECT reads the open web (WebSearch/WebFetch ride Anthropic's infra, so Yahoo/Reddit
 *      don't 403 the container IP). Its folder holds only `brief.json` — what to look up, see
 *      `collectBrief` — and its own past fact files; it gets no brain tool.
 *   2. ANALYSIS reads those facts against the portfolio derived from the runner DB and writes
 *      reports/ into the work dir on the state volume (past reports feed the prompt's continuity
 *      step). It has no web tool. The report lands in the vault through the brain's `create_note`.
 *
 * The quotes the collector finds serve the report only and are never stored: storing one under
 * today's date kept a stale price looking fresh for good, ahead of the valeur de part the ledger
 * carries. Only the quotes job writes `snapshots`.
 */

/** Section 1 of a report (Resume executif, <=5 lines) — heads the web app's Portfolio screen; its line 1 is the next best action. */
export function summaryFromReport(report: string): string {
  const lines = report.split('\n');
  const start = lines.findIndex((l) => /r[eé]sum[eé] ex[eé]cutif|executive summary/i.test(l));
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
export function auditPushBody(summary: string, notePath: string, lang: Lang = 'en'): string {
  return summary || pick(lang, `Résumé exécutif introuvable — rapport complet dans le vault : ${notePath}`, `No executive summary found — full report in the vault: ${notePath}`);
}

/** Topic stamped into each report's `domain:` — a fixed taxonomy slug, not deploy config. */
export const INVEST_TOPIC = 'finance/investissement/audits';

const COLLECT_TOOLS = 'Read,Write,Glob,WebSearch,WebFetch';
const ANALYSIS_TOOLS = 'Read,Write,Glob';

/**
 * The collect run's tool surface: the open web, and file tools confined to its own folder
 * (`restricted`), which holds nothing private — not the portfolio, not the past reports, and
 * nothing it fetches can make it read the Claude/Instagram/brain token files on the state volume.
 * No brain tool at all.
 */
export function collectClaudeOptions(collectDir: string): RunClaudeOptions {
  return { cwd: collectDir, restricted: true, tools: COLLECT_TOOLS, allowedTools: COLLECT_TOOLS };
}

/**
 * The analysis run's tool surface: file tools confined to the work dir, and NO web tool, so what
 * it reads there (portfolio.json, past reports) has no way out. Brain tools: instrument lookup +
 * watchlist upsert only.
 */
export function auditClaudeOptions(workDir: string, brainMcp?: string): RunClaudeOptions {
  return {
    cwd: workDir,
    restricted: true,
    tools: ANALYSIS_TOOLS,
    mcpConfigPath: brainMcp,
    allowedTools:
      ANALYSIS_TOOLS + (brainMcp ? ',mcp__brain__lookup_instrument,mcp__brain__upsert_instrument' : ''),
  };
}

type Position = {
  ticker: string; name: string; isin: string; yahoo_symbol: string; bucket: string; account: string;
  quote: { source?: string } | null; watch_note: { thesis?: unknown; entry_condition?: unknown } | null;
};

/**
 * What the collect run is handed: what to look up on the web, nothing about what the user owns.
 * Built field by field (an allow-list): no quantity, PRU, value, invested amount, P&L, account id
 * or profile ever reaches the run that can send text out. A watchlist line carries its thesis and
 * entry condition, which the collector needs to check that condition; they are notes on a public
 * instrument, not holdings.
 */
export function collectBrief(portfolio: Record<string, unknown>, date: string): Record<string, unknown> {
  const accounts = (portfolio.accounts ?? []) as Array<{ id: string; kind: string; managed: boolean }>;
  const managed = new Set(accounts.filter((a) => a.managed).map((a) => a.id));
  return {
    date,
    instruments: ((portfolio.positions ?? []) as Position[]).map((p) => ({
      ticker: p.ticker,
      name: p.name,
      isin: p.isin,
      yahoo_symbol: p.yahoo_symbol,
      bucket: p.bucket,
      // A `ledger` quote is the price and date of the user's own last operation, not a market quote.
      quote: p.quote?.source === 'ledger' ? null : p.quote,
      // A line of a managed envelope is revalued only when its owner syncs a statement.
      refresh_quote: !managed.has(p.account),
      ...(p.watch_note && { watch: { thesis: p.watch_note.thesis, entry_condition: p.watch_note.entry_condition } }),
    })),
    envelopes: [...new Set(accounts.map((a) => a.kind).filter(Boolean))],
    reddit_subs: portfolio.reddit_subs ?? [],
    news_rss: portfolio.news_rss ?? [],
  };
}

export function investmentAuditJob(
  cfg: RunnerConfig,
  vault: VaultClient,
  auth: ClaudeAuth,
  db: RunnerDb,
  fetchImpl: typeof fetch = fetch,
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

      const today = now.toISOString().slice(0, 10);
      const dated = async (file: string): Promise<string> =>
        `${await fs.readFile(path.resolve('prompts', file), 'utf8')}\n\nDate du jour : ${today} (le AAAA-MM-JJ des noms de fichiers).\n`;
      // The brain is a precondition: the report is written through its `create_note`, so a run
      // that could not deliver it must not spend the 30 min Claude run. The agent also gets
      // lookup_instrument + upsert_instrument over the same /mcp: it registers verified watchlist
      // pistes itself and keeps their memory (thesis, entry condition, review deadline) via
      // watch_note — watchlist-only writes; ledger writes stay human-gated.
      if (!hasBrainMcp(cfg)) {
        throw new Error('the brain is required to write the audit report: set BRAIN_MCP_CLIENT_ID/SECRET/ISSUER/RESOURCE (or BRAIN_MCP_TOKEN)');
      }
      const brain = await openBrain(cfg, fetchImpl); // one token for the Claude run's config and the report write; re-minted once on a 401
      const brainMcp = await writeBrainMcpConfig(cfg, fetchImpl, brain.token);
      // Degraded-but-ok findings a human must fix — the scheduler pushes them (alerts.ts).
      const warnings: string[] = [];
      // Run 1 — collect. Its folder is rebuilt around the brief; its own past fact files stay (theme rotation).
      const collectDir = path.join(workDir, 'collect');
      await fs.mkdir(path.join(collectDir, 'facts'), { recursive: true });
      await fs.writeFile(path.join(collectDir, 'brief.json'), JSON.stringify(collectBrief(portfolio, today), null, 2), 'utf8');
      // 25 min: agent-side web collection is by far the runner's longest run.
      await runClaude(await dated('investment-collect.md'), cfg, auth, 1_500_000, collectClaudeOptions(collectDir));
      // The facts cross to the analysis run as a file this code copies: valid JSON or nothing.
      const factsFile = path.join(collectDir, 'facts', `${today}.json`);
      let facts: unknown;
      try {
        facts = JSON.parse(await fs.readFile(factsFile, 'utf8'));
      } catch {
        return { ok: false, items: 0, message: `the collect run produced no valid facts/${today}.json`, warnings };
      }
      await fs.writeFile(path.join(workDir, 'data', `${today}.json`), JSON.stringify(facts, null, 2), 'utf8');

      // Run 2 — analysis: the portfolio, the facts, no web.
      await runClaude(`${await dated('investment-audit.md')}${cfg.APP_LANGUAGE === 'en' ? 'Write the report in English.\n' : ''}`, cfg, auth, 1_200_000, auditClaudeOptions(workDir, brainMcp));

      let report: string;
      try {
        report = await fs.readFile(path.join(workDir, 'reports', `${today}.md`), 'utf8');
      } catch {
        return { ok: false, items: 0, message: `the analysis run produced no reports/${today}.md`, warnings };
      }

      const summary = summaryFromReport(report);
      if (summary) db.setSetting('audit_summary', JSON.stringify({ date: today, text: summary }));

      // A same-day "Run now" replaces the day's report: create_note refuses an existing path
      // (target_exists), so that case updates the note in place.
      const title = `${today}_audit`;
      let notePath = `${cfg.INVEST_VAULT_FOLDER}/${title}.md`;
      try {
        try {
          const created = await brain.call<{ path?: string }>('create_note', {
            topic: INVEST_TOPIC,
            title,
            type: 'report',
            body: report.trim(),
          });
          notePath = created.path ?? notePath;
        } catch (e) {
          if (!(e instanceof BrainToolError && e.code === 'target_exists')) throw e;
          // The note is at the topic's obsidian folder: ask the brain, not its error text.
          const topic = await brain.call<{ sources?: { obsidian?: { folder?: string } } }>('describe_topic', { slug: INVEST_TOPIC });
          const folder = topic.sources?.obsidian?.folder;
          if (folder) notePath = `${folder}/${title}.md`;
          await brain.call('update_note', { path: notePath, body: report.trim() });
        }
      } catch (e) {
        // Bare "fetch failed" here reads as if the whole audit died, when in fact the expensive
        // part succeeded and only the delivery failed. Name the cause and where the report is.
        throw new Error(
          `brain write failed for ${notePath} (${(e as Error).message}) — the report IS written, ` +
            `at ${path.join(workDir, 'reports', `${today}.md`)}; check the brain /mcp is reachable and the topic ${INVEST_TOPIC} exists`,
        );
      }
      if (!notePath.startsWith(`${cfg.INVEST_VAULT_FOLDER}/`)) {
        const warning = `the brain's topic folder for ${INVEST_TOPIC} (${notePath.split('/').slice(0, -1).join('/')}) differs from the runner's INVEST_VAULT_FOLDER (${cfg.INVEST_VAULT_FOLDER})`;
        log.warn('topic folder differs from INVEST_VAULT_FOLDER', { note: notePath, INVEST_VAULT_FOLDER: cfg.INVEST_VAULT_FOLDER });
        warnings.push(warning);
      }
      log.info('audit note written', { note: notePath });
      const pushFailed = await notify(
        { url: cfg.NTFY_URL, token: cfg.NTFY_TOKEN },
        `${pick(cfg.APP_LANGUAGE, 'Audit portefeuille', 'Portfolio audit')} — ${today}`,
        auditPushBody(summary, notePath, cfg.APP_LANGUAGE),
        fetch,
        'brain,chart_with_upwards_trend',
      );
      // The push is how the summary reaches the phone: a refused one must not pass as a clean run.
      if (pushFailed) warnings.push(`report push to ntfy failed (${pushFailed}) — the note is in the vault: ${notePath}`);
      return { ok: true, items: 1, notes: [notePath], ...(warnings.length > 0 && { warnings }) };
    },
  };
}
