import type { ServerContext } from './context.js';
import { collectAgenda, formatDigest, localYMD, DIGEST_HORIZON_DAYS } from './agenda.js';
import { redact } from './gates.js';
import { vaultHealth } from './core.js';
import { lintDeltaLine, type LintCounts } from './lint.js';
import { log } from './logging.js';
import { pick } from './lang.js';
import { reconcileIndex, type ReconcileReport } from './memory/sync.js';

/**
 * Daily digest scheduler — the proactive half of the agenda feature. Runs INSIDE the
 * existing long-lived process (the M5 http deploy): at DIGEST_TIME (container-local time)
 * it collects the agenda and POSTs a factual, no-LLM digest to ntfy. Agentic enrichment
 * stays OUTSIDE the server (any runtime firing the `daily_briefing` prompt) — this module
 * is pure data the server already owns.
 *
 * ponytail: a setTimeout chain instead of node-cron — "once a day at HH:MM" is six lines
 *   of stdlib; add a cron dep only if schedules ever get more expressive than that.
 */

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Milliseconds from `now` to the next local occurrence of `time` (HH:MM). Pure, testable. */
export function msUntilNext(time: string, now: Date): number {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const next = new Date(now);
  next.setHours(h, m, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

/** Monday in container-local time — the day the weekly vault-lint line rides the digest. */
export function isMonday(iso: string): boolean {
  return new Date(iso).getDay() === 1;
}

/** The weekly lint line (and the counts to persist once it is sent). Never throws: lint must not block the digest. */
async function weeklyLint(ctx: ServerContext): Promise<{ line: string; counts?: LintCounts }> {
  if (!isMonday(ctx.now())) return { line: '' };
  try {
    const { counts } = await vaultHealth(ctx);
    return { line: lintDeltaLine(ctx.store.lastLintSnapshot(), counts), counts };
  } catch (e) {
    log.warn('weekly vault lint failed', { error: (e as Error).message });
    return { line: '' };
  }
}

/**
 * Collect, format, POST to ntfy. Returns false when there was nothing to send.
 * Today's TIMED items (`HH:MM` on the date) additionally get one delayed per-item push each,
 * using ntfy's native scheduled delivery (`Delay` header) — no extra infra, ntfy holds them.
 * `DIGEST_SUMMARY=false` drops the summary push and keeps only those timed reminders.
 */
export async function sendDigest(
  ctx: ServerContext,
  fetchImpl: FetchLike = fetch,
): Promise<boolean> {
  const today = localYMD(ctx.now());
  const { items, warnings } = await collectAgenda(ctx, today, DIGEST_HORIZON_DAYS);
  for (const w of warnings) log.warn('digest source degraded', { warning: w });
  // ntfy is an external sink: high-sensitivity items never leave the box (invariant #3),
  // and the outbound body is secret-scanned like every read path (invariant #2).
  const sendable = items.filter((i) => !i.high);
  // Mondays: one line of what changed in the vault lint since last week (counts only, no content).
  const lint = ctx.config.DIGEST_SUMMARY ? await weeklyLint(ctx) : { line: '' };
  if (sendable.length === 0 && !lint.line) {
    log.info('digest: nothing due, skipping notification', { today });
    return false;
  }
  const auth: Record<string, string> = ctx.config.NTFY_TOKEN
    ? { Authorization: `Bearer ${ctx.config.NTFY_TOKEN}` }
    : {};
  if (ctx.config.DIGEST_SUMMARY) {
    const body = redact([formatDigest(sendable, ctx.config.APP_LANGUAGE), lint.line].filter(Boolean).join('\n\n'));
    const res = await fetchImpl(ctx.config.NTFY_URL!, {
      method: 'POST',
      // Header values are ASCII-safe here (title has no accents; emoji stay in the body).
      headers: { ...auth, Title: `${pick(ctx.config.APP_LANGUAGE, 'Agenda du', 'Agenda for')} ${today}`, Tags: 'brain,calendar' },
      body,
    });
    if (!res.ok) throw new Error(`ntfy POST failed (${res.status})`);
    log.info('digest sent', { today, items: sendable.length });
    if (lint.counts) ctx.store.saveLintSnapshot(ctx.now(), lint.counts); // only after the line went out
  }

  // Delayed per-item pushes for today's timed items still ahead of us (ntfy needs >10s lead;
  // anything already past was covered by the morning summary — the digest or the briefing).
  const now = new Date(ctx.now());
  // Not for calendar events: Google already notifies its own.
  for (const item of sendable.filter((i) => i.daysUntil === 0 && i.time && i.kind !== 'event')) {
    const [h = 0, m = 0] = item.time!.split(':').map(Number);
    const at = new Date(now);
    at.setHours(h, m, 0, 0);
    if (at.getTime() <= now.getTime() + 10_000) continue;
    try {
      const push = await fetchImpl(ctx.config.NTFY_URL!, {
        method: 'POST',
        headers: {
          ...auth,
          Title: pick(ctx.config.APP_LANGUAGE, 'Rappel', 'Reminder'),
          Tags: 'brain,alarm_clock',
          Delay: String(Math.floor(at.getTime() / 1000)),
        },
        body: redact(`⏰ ${item.text} ${pick(ctx.config.APP_LANGUAGE, 'à', 'at')} ${item.time} [${item.uri}]`),
      });
      if (!push.ok) throw new Error(`HTTP ${push.status}`);
    } catch (e) {
      // One failed scheduling never voids the digest already sent — log and keep going.
      log.warn('timed reminder scheduling failed', { time: item.time, error: (e as Error).message });
    }
  }
  return true;
}

/** Arm the daily timer. No-op unless NTFY_URL is configured. */
export function startScheduler(ctx: ServerContext, fetchImpl: FetchLike = fetch): void {
  if (!ctx.config.NTFY_URL) return;
  const schedule = (): void => {
    const timer = setTimeout(
      () => {
        sendDigest(ctx, fetchImpl)
          .catch((e) => log.error('digest failed', { error: (e as Error).message }))
          .finally(schedule); // re-arm for tomorrow whatever happened
      },
      msUntilNext(ctx.config.DIGEST_TIME, new Date()),
    );
    timer.unref(); // never keep an exiting stdio process alive just for the digest
  };
  schedule();
  log.info('digest scheduler armed', {
    time: ctx.config.DIGEST_TIME,
    summary: ctx.config.DIGEST_SUMMARY,
  });
}

// ── Vault index reconcile (MEMORY_SEARCH) ─────────────────────────────────────

/** Local time of the nightly vault → index reconcile. */
export const RECONCILE_TIME = '03:30';

/**
 * One ntfy line, only when a reconcile failed on some notes or a guard stopped it (counts only, never
 * content). No-op unless NTFY_URL is set. Returns whether a push went out.
 */
export async function sendDriftAlert(
  ctx: ServerContext,
  report: ReconcileReport,
  fetchImpl: FetchLike = fetch,
): Promise<boolean> {
  if (report.stopped === 'busy') {
    log.info('index reconcile skipped: another run is in progress');
    return false;
  }
  if (!ctx.config.NTFY_URL || (report.failed === 0 && !report.stopped)) return false;
  const say = (fr: string, en: string) => pick(ctx.config.APP_LANGUAGE, fr, en);
  const body =
    `${say('Index du vault', 'Vault index')}: ${report.stopped ? `${say('arrêt', 'stopped')} (${report.stopped}${report.held ? `, ${report.held} ${say('suppressions retenues', 'deletions held')}` : ''})` : say('terminé', 'done')}` +
    ` — ${report.vault} notes, ${report.documents} ${say('indexées', 'indexed')}, +${report.added} ~${report.replaced} →${report.moved} -${report.removed}, ${report.failed} ${say('en échec', 'failed')}`;
  const res = await fetchImpl(ctx.config.NTFY_URL, {
    method: 'POST',
    headers: {
      ...(ctx.config.NTFY_TOKEN ? { Authorization: `Bearer ${ctx.config.NTFY_TOKEN}` } : {}),
      Title: pick(ctx.config.APP_LANGUAGE, 'Index memoire', 'Memory index'),
      Tags: 'brain,warning',
    },
    body: redact(body),
  });
  if (!res.ok) throw new Error(`ntfy POST failed (${res.status})`);
  return true;
}

/** Arm the nightly reconcile (same setTimeout chain as the digest). No-op unless MEMORY_SEARCH built an index. */
export function startReconcileScheduler(ctx: ServerContext, fetchImpl: FetchLike = fetch): void {
  if (!ctx.memory) return;
  const schedule = (): void => {
    const timer = setTimeout(
      () => {
        reconcileIndex(ctx)
          .then((r) => sendDriftAlert(ctx, r, fetchImpl))
          .catch((e) => log.error('index reconcile failed', { error: (e as Error).message }))
          .finally(schedule);
      },
      msUntilNext(RECONCILE_TIME, new Date()),
    );
    timer.unref();
  };
  schedule();
  log.info('index reconcile scheduler armed', { time: RECONCILE_TIME });
}
