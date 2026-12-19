import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildDashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';
import { ClaudeAuth } from '../src/claude.js';
import { JobScheduler } from '../src/scheduler.js';
import { RunnerDb } from '../src/db.js';

const spent = (ms: number, tokensIn: number, tokensOut: number, costUsd: number) => ({ ms, calls: 1, turns: 1, tokensIn, tokensOut, costUsd });

describe('RunnerDb.spendByDay', () => {
  it('sums runs per UTC day, oldest first, and ignores runs before `since`', async () => {
    const db = new RunnerDb(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'runner-day-')), 'r.db'));
    db.recordRun('a', '2026-12-01T23:59:00Z', { ok: true, items: 0 }, spent(100, 10, 5, 0.5));
    db.recordRun('a', '2026-12-02T00:01:00Z', { ok: true, items: 0 }, spent(200, 20, 10, 1));
    db.recordRun('b', '2026-12-02T08:00:00Z', { ok: false, items: 0 }, spent(300, 30, 15, 2));
    db.recordRun('a', '2026-11-01T08:00:00Z', { ok: true, items: 0 }, spent(1, 1, 1, 9));
    expect(db.spendByDay('2026-12-01')).toEqual([
      { day: '2026-12-01', runs: 1, ms: 100, tokensIn: 10, tokensOut: 5, costUsd: 0.5 },
      { day: '2026-12-02', runs: 2, ms: 500, tokensIn: 50, tokensOut: 25, costUsd: 3 },
    ]);
    db.close();
  });
});

describe('GET /status.json', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-status-'));
    const cfg = loadConfig({ OBSIDIAN_API_URL: 'https://v.example:27124', OBSIDIAN_API_KEY: 'k', STATE_DIR: dir } as NodeJS.ProcessEnv);
    await fs.writeFile(
      path.join(dir, 'claude-token.json'),
      JSON.stringify({ accessToken: 'sk-ant-SECRET-access', refreshToken: 'SECRET-refresh', obtainedAt: '2026-12-01T00:00:00Z', expiresAt: Date.now() + 3 * 86_400_000 }),
    );
    const db = new RunnerDb(path.join(dir, 'runner.db'));
    db.recordRun('demo', new Date().toISOString(), { ok: true, items: 1, message: 'fait' }, spent(1000, 10, 5, 0.25));
    const dayStart = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10) + 'T00:00:00.000Z';
    db.recordRun('edge', dayStart(29), { ok: true, items: 0 }, spent(1, 1, 1, 7)); // first day of the window
    db.recordRun('many', dayStart(29), { ok: true, items: 0, notes: Array.from({ length: 80 }, (_, i) => `n${i}.md`) }, spent(0, 0, 0, 0));
    db.recordRun('old', dayStart(30), { ok: true, items: 0 }, spent(1, 1, 1, 9)); // just outside
    const scheduler = new JobScheduler(db, {});
    scheduler.register({ id: 'demo', description: 'd', intervalMinutes: 60, jitterMinutes: 0, manual: true, run: async () => ({ ok: true, items: 0 }) });
    server = buildDashboard(cfg, new ClaudeAuth(dir), scheduler, db).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
  });

  it('serves jobs, account state, spend and the daily series, with no token anywhere', async () => {
    const res = await fetch(`${base}/status.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const text = await res.text();
    expect(text).not.toMatch(/SECRET|accessToken|refreshToken|sk-ant/);
    const body = JSON.parse(text) as Record<string, any>;
    expect(body.jobs[0]).toMatchObject({ id: 'demo', manual: true, running: false, schedule: 'toutes les 60 min' });
    expect(body.claude).toEqual({ signedIn: true, obtainedAt: '2026-12-01T00:00:00Z', hasRefresh: true, expired: false, daysLeft: 2 });
    expect(body.instagram).toMatchObject({ ok: false });
    expect(body.spend30.demo).toMatchObject({ runs: 1, costUsd: 0.25 });
    expect(body.spend30.edge).toMatchObject({ runs: 1 });
    expect(body.spend30.old).toBeUndefined();
    expect(body.daily).toHaveLength(2); // edge day + today, same days as spend30
    expect(body.daily[1]).toMatchObject({ runs: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.25 });
  });

  it('GET /runs.json caps notes per run and reports the total', async () => {
    const { runs } = (await (await fetch(`${base}/runs.json`)).json()) as { runs: Array<{ job: string; notes: string[]; notesTotal: number }> };
    const many = runs.find((r) => r.job === 'many')!;
    expect(many.notes).toHaveLength(50);
    expect(many.notesTotal).toBe(80);
  });

  it('GET /runs.json lists the latest runs with usage and no credential field', async () => {
    const res = await fetch(`${base}/runs.json`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/SECRET|accessToken|refreshToken|sk-ant|token"/i);
    const { runs } = JSON.parse(text) as { runs: Array<Record<string, unknown>> };
    expect(runs.length).toBeLessThanOrEqual(50);
    expect(runs.find((r) => r.job === 'demo')).toEqual({ id: expect.any(Number), job: 'demo', at: expect.any(String), ok: true, items: 1, message: 'fait', notes: [], notesTotal: 0, ms: 1000, tokensIn: 10, tokensOut: 5, costUsd: 0.25 });
  });

  // Last: it runs the job, which adds a run to the history the tests above count.
  it('GET /jobs/:id/log.json serves the lines of the last run, and 404 for an unknown job', async () => {
    expect((await fetch(`${base}/jobs/nope/log.json`)).status).toBe(404);
    expect(await (await fetch(`${base}/jobs/demo/log.json`)).json()).toEqual({ running: false, startedAt: null, lines: [] });
    expect((await fetch(`${base}/jobs/demo/run`, { method: 'POST' })).status).toBe(202);
    await vi.waitFor(async () => {
      const kept = (await (await fetch(`${base}/jobs/demo/log.json`)).json()) as { running: boolean; startedAt: string; lines: Array<{ msg: string; ts: string; level: string; detail: string }> };
      expect(kept.running).toBe(false);
      expect(kept.lines.map((l) => l.msg)).toEqual(['job started', 'job finished']);
      expect(kept.lines[0]).toEqual({ ts: expect.any(String), level: 'info', msg: 'job started', detail: 'job=demo' });
      expect(Date.parse(kept.startedAt)).not.toBeNaN();
    });
    const status = (await (await fetch(`${base}/status.json`)).json()) as { jobs: Array<{ activity: string | null }> };
    expect(status.jobs[0]!.activity).toBeNull(); // only a running job says what it is doing
  });
});
