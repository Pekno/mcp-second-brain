import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * The minimal generic job model: a job has an id, a cadence, and a run(). The scheduler
 * (../scheduler.ts) owns timers and failure alerting; jobs own only their pipeline.
 * Instagram bookmarks is job #1; a future `daily_briefing` enrichment agent is job #2.
 */

export interface JobResult {
  ok: boolean;
  /** Items successfully processed this run (reels summarized, notes written…). */
  items: number;
  message?: string;
  /** Vault paths of the notes this run produced — surfaced on the dashboard per run. */
  notes?: string[];
}

export interface Job {
  readonly id: string;
  /** One-line dashboard blurb: what the job produces + its cadence. */
  readonly description?: string;
  /** Base cadence; the scheduler adds random jitter on top. */
  readonly intervalMinutes: number;
  readonly jitterMinutes: number;
  /** Daily at this local HH:MM instead of the interval cadence (recap-style jobs). */
  readonly atTime?: string;
  run(): Promise<JobResult>;
}

/** Persisted per-job status, surfaced on the dashboard and kept across restarts. */
export interface JobStatus {
  lastRunAt?: string;
  lastResult?: JobResult;
  consecutiveFailures: number;
  totalItems: number;
  /** Rolling history of produced notes (newest first, capped) — what each run generated. */
  recentNotes: Array<{ path: string; at: string }>;
}

export const RECENT_NOTES_CAP = 20;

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
