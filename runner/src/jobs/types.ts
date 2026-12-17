import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * The minimal generic job model: a job has an id, a cadence, and a run(). The scheduler
 * (../scheduler.ts) owns timers and run alerting (../alerts.ts); jobs own only their pipeline.
 * Instagram bookmarks is job #1; a future `daily_briefing` enrichment agent is job #2.
 */

export interface JobResult {
  ok: boolean;
  /** Items successfully processed this run (reels summarized, notes written…). */
  items: number;
  message?: string;
  /** Vault paths of the notes this run produced — surfaced on the dashboard per run. */
  notes?: string[];
  /**
   * The run succeeded DEGRADED and a human must fix something (a refused token…). Pushed to
   * ntfy on every run and folded into the stored message (../alerts.ts) — not for routine noise.
   */
  warnings?: string[];
  /** One row per unit of work (a reel), failed ones included — stored as job_items. */
  itemLog?: JobItem[];
}

export interface JobItem {
  /** What the item is, e.g. the reel code. */
  key: string;
  ok: boolean;
  error?: string;
  ms: number;
  tokens: number;
}

export interface Job {
  readonly id: string;
  /** One-line dashboard blurb: what the job produces + its cadence. */
  readonly description?: string;
  /** Base cadence; the scheduler adds random jitter on top. */
  readonly intervalMinutes: number;
  readonly jitterMinutes: number;
  /** Never armed by the scheduler: runs only when triggered by hand (jobs that write new files). */
  readonly manual?: boolean;
  /** Daily at this local HH:MM instead of the interval cadence (recap-style jobs). */
  readonly atTime?: string;
  run(): Promise<JobResult>;
}

/**
 * Per-job status surfaced on the dashboard. Kept in memory and seeded from the DB's
 * job_runs history at boot (db.ts) — produced notes live there too, per run, uncapped.
 */
export interface JobStatus {
  lastRunAt?: string;
  lastResult?: JobResult;
  consecutiveFailures: number;
  totalItems: number;
}

/** Read a JSON file, returning `fallback` when missing or corrupt (state is best-effort). */
export async function loadJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Write JSON via tmp+rename so a crash mid-write never corrupts existing state. */
export async function saveJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Unique tmp per write: concurrent saves (two jobs finishing at once) must not race on one tmp path.
  const tmp = `${file}.${process.hrtime.bigint()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await fs.rename(tmp, file);
}
