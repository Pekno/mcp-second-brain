import path from 'node:path';
import { log } from './log.js';
import { loadJson, saveJson, RECENT_NOTES_CAP } from './jobs/types.js';
import type { Job, JobResult, JobStatus } from './jobs/types.js';

const emptyStatus = (): JobStatus => ({ consecutiveFailures: 0, totalItems: 0, recentNotes: [] });

/**
 * Per-job setTimeout chain — same pattern as the server's digest scheduler (a cron dep
 * for "every N minutes ± jitter" would be overkill). Jitter keeps the Instagram access
 * pattern non-robotic. Status is persisted to /state/jobs.json for the dashboard, and
 * repeated failures raise one ntfy alert instead of failing silently.
 */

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
}

/** Fire-and-forget ntfy push (failure alerts, briefing delivery). */
export async function notify(
  ntfy: NtfyConfig,
  title: string,
  body: string,
  fetchImpl: typeof fetch = fetch,
  tags = 'brain,warning',
): Promise<void> {
  if (!ntfy.url) return;
  try {
    const headers: Record<string, string> = { Title: title, Tags: tags };
    if (ntfy.token) headers.Authorization = `Bearer ${ntfy.token}`;
    const res = await fetchImpl(ntfy.url, { method: 'POST', headers, body });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    log.warn('ntfy alert failed', { error: (e as Error).message });
  }
}

export class JobScheduler {
  private readonly jobs = new Map<string, Job>();
  private readonly status = new Map<string, JobStatus>();
  private readonly running = new Set<string>();
  private readonly nextRunAt = new Map<string, string>();
  private readonly statusFile: string;

  constructor(
    stateDir: string,
    private readonly ntfy: NtfyConfig = {},
    private readonly rand: () => number = Math.random,
  ) {
    this.statusFile = path.join(stateDir, 'jobs.json');
  }

  register(job: Job): void {
    this.jobs.set(job.id, job);
    this.status.set(job.id, emptyStatus());
  }

  async start(): Promise<void> {
    const persisted = await loadJson<Record<string, JobStatus>>(this.statusFile, {});
    for (const [id, s] of Object.entries(persisted)) {
      // Spread over defaults: state files written by older versions lack newer fields.
      if (this.status.has(id)) this.status.set(id, { ...emptyStatus(), ...s });
    }
    // First run waits a full cycle: a container restart must not hammer Instagram,
    // and sign-ins happen on the dashboard first. "Run now" covers immediacy.
    for (const job of this.jobs.values()) this.arm(job, this.delayFor(job));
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

  snapshot(): Array<{ id: string; description: string; running: boolean; nextRunAt?: string } & JobStatus> {
    return [...this.jobs.values()].map((job) => ({
      id: job.id,
      description: job.description ?? '',
      running: this.running.has(job.id),
      nextRunAt: this.nextRunAt.get(job.id),
      ...(this.status.get(job.id) ?? emptyStatus()),
    }));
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
    const s = this.status.get(job.id) ?? emptyStatus();
    log.info('job started', { job: job.id });
    let result: JobResult;
    try {
      result = await job.run();
    } catch (e) {
      result = { ok: false, items: 0, message: (e as Error).message };
    }
    this.running.delete(job.id);
    s.lastRunAt = new Date().toISOString();
    s.lastResult = result;
    s.totalItems += result.items;
    s.consecutiveFailures = result.ok ? 0 : s.consecutiveFailures + 1;
    if (result.notes?.length) {
      s.recentNotes = [
        ...result.notes.map((path) => ({ path, at: s.lastRunAt as string })),
        ...s.recentNotes,
      ].slice(0, RECENT_NOTES_CAP);
    }
    this.status.set(job.id, s);
    await saveJson(this.statusFile, Object.fromEntries(this.status)).catch((e) =>
      log.warn('job status persist failed', { error: (e as Error).message }),
    );
    log.info('job finished', { job: job.id, ok: result.ok, items: result.items, message: result.message });
    if (s.consecutiveFailures === FAILURE_ALERT_THRESHOLD) {
      await notify(
        this.ntfy,
        `brain-runner: ${job.id} failing`,
        `${s.consecutiveFailures} consecutive failures. Last error: ${result.message ?? 'unknown'}. Check the dashboard.`,
      );
    }
  }
}
