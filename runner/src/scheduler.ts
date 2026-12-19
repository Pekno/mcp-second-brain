import { captureLog, log } from './log.js';
import type { RunLine } from './log.js';
import { runAlert, runSummary } from './alerts.js';
import type { Job, JobResult, JobStatus } from './jobs/types.js';
import type { RunnerDb } from './db.js';
import { emptyUsage, withUsage } from './claude.js';

const emptyStatus = (): JobStatus => ({ consecutiveFailures: 0, totalItems: 0 });

/**
 * Per-job setTimeout chain — same pattern as the server's digest scheduler (a cron dep
 * for "every N minutes ± jitter" would be overkill). Jitter keeps the Instagram access
 * pattern non-robotic. Every finished run is appended to the DB's job_runs table (the
 * dashboard's history + produced-notes source), and failures, recoveries and degraded
 * runs push to ntfy with the fix spelled out (policy + wording: ./alerts.ts).
 */

/** Consecutive failures that earn one "still failing" reminder; the dashboard flags a job from here too. */
export const FAILURE_ALERT_THRESHOLD = 3;

/** Delay to the next run: interval plus 0..jitter random minutes. Pure, testable. */
export function nextDelayMs(intervalMinutes: number, jitterMinutes: number, rand: () => number = Math.random): number {
  return Math.round((intervalMinutes + rand() * jitterMinutes) * 60_000);
}

/** Ms from `now` to the next local occurrence of `time` (HH:MM) — same pattern as brain-mcp's digest. */
export function msUntilNext(time: string, now: Date): number {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const next = new Date(now);
  next.setHours(h, m, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

export interface NtfyConfig {
  url?: string | undefined;
  token?: string | undefined;
  /** Public dashboard URL — run alerts open it on tap. */
  dashboardUrl?: string | undefined;
}

export interface NtfyExtras {
  /** 1 min … 5 max; ntfy's default is 3. */
  priority?: number;
  /** URL opened when the notification is tapped. */
  click?: string;
  /** ntfy action buttons, e.g. `view, Open dashboard, https://…`. */
  actions?: string;
}

/**
 * fetch refuses header values above U+00FF — the audit's "Audit portefeuille — <date>" title
 * threw, and the push silently never left. ntfy decodes RFC 2047 encoded-words, so anything
 * non-ASCII goes out base64'd; newlines would split the header, so they become spaces.
 */
export function ntfyHeader(value: string): string {
  const flat = value.replace(/[\r\n]+/g, ' ');
  return /^[\x20-\x7e]*$/.test(flat) ? flat : `=?UTF-8?B?${Buffer.from(flat, 'utf8').toString('base64')}?=`;
}

/**
 * ntfy's default message-size-limit, in BYTES. A larger body is not truncated by ntfy: it becomes
 * an "attachment.txt" file, or — attachments off, the common self-hosted setup — the publish is
 * refused with a 400. The audit's old `slice(0, 4000)` counted CHARACTERS, and French text (é, €,
 * —) runs past 4096 bytes well before 4000 chars, so the report push silently never arrived.
 */
export const NTFY_MAX_BODY_BYTES = 4096;

/** `text` cut to fit `maxBytes` of UTF-8 — on a code-point boundary, the cut marked with "…". */
export function fitNtfyBody(text: string, maxBytes = NTFY_MAX_BODY_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const marker = '\n…';
  const budget = maxBytes - Buffer.byteLength(marker, 'utf8');
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > budget) break;
    bytes += n;
    end += ch.length; // a surrogate pair is one code point but two UTF-16 units
  }
  return text.slice(0, end) + marker;
}

/**
 * Fire-and-forget ntfy push (run alerts, briefing and audit delivery). Never throws: resolves the
 * failure reason (already logged) so a job whose push IS its delivery can surface it, or undefined
 * when sent — or when ntfy is off.
 */
export async function notify(
  ntfy: NtfyConfig,
  title: string,
  body: string,
  fetchImpl: typeof fetch = fetch,
  tags = 'brain,warning',
  extras: NtfyExtras = {},
): Promise<string | undefined> {
  if (!ntfy.url) return undefined;
  try {
    const headers: Record<string, string> = { Title: ntfyHeader(title), Tags: tags };
    if (extras.priority !== undefined) headers.Priority = String(extras.priority);
    if (extras.click) headers.Click = ntfyHeader(extras.click);
    if (extras.actions) headers.Actions = ntfyHeader(extras.actions);
    if (ntfy.token) headers.Authorization = `Bearer ${ntfy.token}`;
    const res = await fetchImpl(ntfy.url, { method: 'POST', headers, body: fitNtfyBody(body) });
    // ntfy's JSON error names the cause ("attachments not allowed", "unauthorized"…) — keep it.
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`.trim());
    return undefined;
  } catch (e) {
    const error = (e as Error).message;
    log.warn('ntfy alert failed', { error });
    return error;
  }
}

export class JobScheduler {
  private readonly jobs = new Map<string, Job>();
  private readonly status = new Map<string, JobStatus>();
  private readonly running = new Set<string>();
  private readonly nextRunAt = new Map<string, string>();
  // shortcut: a job's run log lives in memory, so a restart forgets it; store it with the run in the DB if the log of older runs is wanted.
  private readonly logs = new Map<string, { startedAt: string; lines: RunLine[] }>();

  constructor(
    private readonly db: RunnerDb,
    private readonly ntfy: NtfyConfig = {},
    private readonly rand: () => number = Math.random,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  register(job: Job): void {
    this.jobs.set(job.id, job);
    this.status.set(job.id, emptyStatus());
  }

  async start(): Promise<void> {
    // Seed in-memory status from the durable run history.
    for (const id of this.jobs.keys()) this.status.set(id, this.db.jobStats(id));
    // First run waits a full cycle: a container restart must not hammer Instagram,
    // and sign-ins happen on the dashboard first. "Run now" covers immediacy.
    for (const job of this.jobs.values()) if (!job.manual) this.arm(job, this.delayFor(job));
    log.info('scheduler armed', { jobs: [...this.jobs.keys()] });
  }

  /** Time-of-day jobs fire at their HH:MM; interval jobs fire every interval ± jitter. */
  private delayFor(job: Job): number {
    return job.atTime
      ? msUntilNext(job.atTime, new Date())
      : nextDelayMs(job.intervalMinutes, job.jitterMinutes, this.rand);
  }

  /** Manual trigger from the dashboard; returns false when the job is already running. */
  async trigger(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job || this.running.has(id)) return false;
    void this.execute(job);
    return true;
  }

  snapshot(): Array<
    { id: string; description: string; running: boolean; manual: boolean; atTime?: string; intervalMinutes: number; nextRunAt?: string; activity?: string } & JobStatus
  > {
    return [...this.jobs.values()].map((job) => {
      const running = this.running.has(job.id);
      // What a running job is doing: the last line it logged.
      const last = running ? this.logs.get(job.id)?.lines.at(-1) : undefined;
      return {
        id: job.id,
        description: job.description ?? '',
        running,
        manual: Boolean(job.manual),
        atTime: job.atTime,
        intervalMinutes: job.intervalMinutes,
        nextRunAt: this.nextRunAt.get(job.id),
        ...(last && { activity: last.detail ? `${last.msg} · ${last.detail}` : last.msg }),
        ...(this.status.get(job.id) ?? emptyStatus()),
      };
    });
  }

  /** The log of a job's current run, or of its last one since the runner started; undefined for an unknown job. */
  runLog(id: string): { running: boolean; startedAt: string | null; lines: RunLine[] } | undefined {
    if (!this.jobs.has(id)) return undefined;
    const kept = this.logs.get(id);
    return { running: this.running.has(id), startedAt: kept?.startedAt ?? null, lines: kept?.lines ?? [] };
  }

  private arm(job: Job, delayMs: number): void {
    this.nextRunAt.set(job.id, new Date(Date.now() + delayMs).toISOString());
    const timer = setTimeout(() => {
      void this.execute(job).finally(() => {
        this.arm(job, this.delayFor(job));
      });
    }, delayMs);
    timer.unref();
  }

  private async execute(job: Job): Promise<void> {
    if (this.running.has(job.id)) return; // overlap guard: a slow run just skips a beat
    this.running.add(job.id);
    const lines: RunLine[] = [];
    this.logs.set(job.id, { startedAt: new Date().toISOString(), lines });
    await captureLog(lines, () => this.runOnce(job));
  }

  private async runOnce(job: Job): Promise<void> {
    const s = this.status.get(job.id) ?? emptyStatus();
    log.info('job started', { job: job.id });
    let result: JobResult;
    const usage = emptyUsage();
    const started = Date.now();
    try {
      result = await withUsage(usage, () => job.run());
    } catch (e) {
      result = { ok: false, items: 0, message: (e as Error).message };
    }
    const spent = { ...usage, ms: Date.now() - started };
    this.running.delete(job.id);
    // Captured before the update: the alert policy compares this run against the streak so far.
    const prev = { failures: s.consecutiveFailures, message: s.lastResult?.message };
    // Stored with warnings folded into the message, so the dashboard shows a degraded run too.
    const summary = runSummary(result);
    const recorded: JobResult = { ...result, message: summary };
    s.lastRunAt = new Date().toISOString();
    s.lastResult = recorded;
    s.totalItems += result.items;
    s.consecutiveFailures = result.ok ? 0 : s.consecutiveFailures + 1;
    this.status.set(job.id, s);
    try {
      this.db.recordRun(job.id, s.lastRunAt, recorded, spent);
    } catch (e) {
      log.warn('job run persist failed', { error: (e as Error).message });
    }
    log.info('job finished', {
      job: job.id, ok: result.ok, items: result.items, message: summary,
      ms: spent.ms, tokensIn: spent.tokensIn, tokensOut: spent.tokensOut, costUsd: spent.costUsd,
    });
    const alert = runAlert(job.id, prev, result, FAILURE_ALERT_THRESHOLD);
    if (alert) {
      const url = this.ntfy.dashboardUrl;
      await notify(this.ntfy, `brain-runner: ${alert.title}`, alert.body, this.fetchImpl, alert.tags, {
        priority: alert.priority,
        ...(url && { click: url, actions: `view, Open dashboard, ${url}` }),
      });
    }
  }
}
