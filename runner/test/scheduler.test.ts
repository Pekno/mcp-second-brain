import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  JobScheduler,
  msUntilNext,
  nextDelayMs,
  notify,
  ntfyHeader,
  fitNtfyBody,
  FAILURE_ALERT_THRESHOLD,
  NTFY_MAX_BODY_BYTES,
} from '../src/scheduler.js';
import { RunnerDb } from '../src/db.js';
import { addUsage } from '../src/claude.js';
import { log } from '../src/log.js';
import type { Job } from '../src/jobs/types.js';

const tmpDir = (): Promise<string> => fs.mkdtemp(path.join(os.tmpdir(), 'runner-test-'));
const tmpDb = async (): Promise<RunnerDb> => new RunnerDb(path.join(await tmpDir(), 'runner.db'));

describe('nextDelayMs', () => {
  it('interval + 0..jitter, deterministic with injected rand', () => {
    expect(nextDelayMs(240, 60, () => 0)).toBe(240 * 60_000);
    expect(nextDelayMs(240, 60, () => 1)).toBe(300 * 60_000);
    expect(nextDelayMs(240, 60, () => 0.5)).toBe(270 * 60_000);
  });
});

describe('msUntilNext', () => {
  it('targets today when still ahead, tomorrow when passed', () => {
    const now = new Date(2026, 6, 15, 6, 0, 0);
    expect(msUntilNext('07:30', now)).toBe(90 * 60_000);
    expect(msUntilNext('05:00', now)).toBe(23 * 60 * 60_000);
  });
});

describe('notify', () => {
  it('POSTs with title/tags and bearer token', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    await notify({ url: 'https://ntfy.example/brain', token: 't0k' }, 'Title!', 'body', fetchImpl);
    expect(calls[0]?.url).toBe('https://ntfy.example/brain');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Title).toBe('Title!');
    expect(headers.Authorization).toBe('Bearer t0k');
  });

  it('no url → silent no-op; failures never throw, they resolve the reason', async () => {
    await expect(notify({}, 't', 'b')).resolves.toBeUndefined();
    const failing = vi.fn(async () => new Response('', { status: 500 })) as unknown as typeof fetch;
    await expect(notify({ url: 'https://x.example' }, 't', 'b', failing)).resolves.toBe('HTTP 500');
    const refused = vi.fn(
      async () => new Response('{"code":40014,"http":400,"error":"invalid request: attachments not allowed"}', { status: 400 }),
    ) as unknown as typeof fetch;
    await expect(notify({ url: 'https://x.example' }, 't', 'b', refused)).resolves.toMatch(/HTTP 400 .*attachments not allowed/);
    const ok = vi.fn(async () => new Response('', { status: 200 })) as unknown as typeof fetch;
    await expect(notify({ url: 'https://x.example' }, 't', 'b', ok)).resolves.toBeUndefined();
  });

  it('a 4000-char French report goes out under ntfy\'s 4096-BYTE limit (it used to be refused)', async () => {
    let sent = '';
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sent = String(init?.body);
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const report = '## Résumé exécutif — 12 345,67 € 📈\n'.repeat(400);
    expect(Buffer.byteLength(report.slice(0, 4000), 'utf8')).toBeGreaterThan(NTFY_MAX_BODY_BYTES); // the old cut
    await notify({ url: 'https://ntfy.example/brain' }, 't', report, fetchImpl);
    expect(Buffer.byteLength(sent, 'utf8')).toBeLessThanOrEqual(NTFY_MAX_BODY_BYTES);
    expect(sent.endsWith('\n…')).toBe(true);
    expect(report.startsWith(sent.slice(0, -2))).toBe(true);
  });

  it('a non-Latin1 title (the audit\'s em dash) is RFC 2047-encoded, so real fetch accepts it', async () => {
    expect(ntfyHeader('plain ascii')).toBe('plain ascii');
    const encoded = ntfyHeader('Audit portefeuille — 2026-10-13');
    expect(encoded).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    expect(Buffer.from(encoded.slice(10, -2), 'base64').toString('utf8')).toBe('Audit portefeuille — 2026-10-13');
    expect(ntfyHeader('a\r\nInjected: x')).toBe('a Injected: x');
    // The raw value is what used to throw inside fetch; the encoded one builds a valid Headers.
    expect(() => new Headers({ Title: 'Audit portefeuille — x' })).toThrow();
    expect(() => new Headers({ Title: encoded })).not.toThrow();
  });

  it('carries priority / click / actions extras', async () => {
    let headers: Record<string, string> = {};
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      headers = init?.headers as Record<string, string>;
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    await notify({ url: 'https://ntfy.example/brain' }, 't', 'b', fetchImpl, 'brain', {
      priority: 4,
      click: 'https://brain.example/ui/jobs',
      actions: 'view, Open dashboard, https://brain.example/ui/jobs',
    });
    expect(headers.Priority).toBe('4');
    expect(headers.Click).toBe('https://brain.example/ui/jobs');
    expect(headers.Actions).toContain('Open dashboard');
  });
});

describe('fitNtfyBody', () => {
  it('leaves a fitting body alone and never splits a multi-byte character', () => {
    expect(fitNtfyBody('court é')).toBe('court é');
    const exact = 'é'.repeat(NTFY_MAX_BODY_BYTES / 2); // exactly the limit
    expect(fitNtfyBody(exact)).toBe(exact);
    for (const unit of ['é', '€', '📈']) {
      for (const pad of ['', 'a', 'aa', 'aaa']) {
        const out = fitNtfyBody(pad + unit.repeat(3000), 100);
        expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(100);
        expect(out).not.toContain('�');
        expect(out.slice(0, -2).replace(pad, '').split(unit).every((s) => s === '')).toBe(true);
      }
    }
  });
});

describe('JobScheduler', () => {
  function fakeJob(results: Array<{ ok: boolean; items: number; message?: string }>): Job & { runs: number } {
    const job = {
      id: 'fake',
      intervalMinutes: 999,
      jitterMinutes: 0,
      runs: 0,
      async run() {
        const r = results[Math.min(job.runs, results.length - 1)]!;
        job.runs++;
        return r;
      },
    };
    return job;
  }

  it('trigger runs the job, updates status, persists it to the DB', async () => {
    const db = await tmpDb();
    const sched = new JobScheduler(db, {});
    const job = fakeJob([{ ok: true, items: 3 }]);
    sched.register(job);
    expect(await sched.trigger('fake')).toBe(true);
    await vi.waitFor(() => expect(job.runs).toBe(1));
    await vi.waitFor(async () => {
      const snap = sched.snapshot()[0]!;
      expect(snap.lastResult?.ok).toBe(true);
      expect(snap.totalItems).toBe(3);
      expect(snap.consecutiveFailures).toBe(0);
    });
    // Durable history: a fresh scheduler over the same DB seeds from it.
    expect(db.jobStats('fake').totalItems).toBe(3);
    const sched2 = new JobScheduler(db, {});
    sched2.register(fakeJob([{ ok: true, items: 0 }]));
    await sched2.start();
    expect(sched2.snapshot()[0]!.totalItems).toBe(3);
  });

  it('keeps the log of each job\'s own run, shows the last line while it runs, and starts over at the next run', async () => {
    const sched = new JobScheduler(await tmpDb(), {});
    const gate: Record<string, () => void> = {};
    const talking = (id: string): Job => ({
      id,
      intervalMinutes: 999,
      jitterMinutes: 0,
      async run() {
        log.info(`${id} working`, { file: 'a.mp4', done: '40 %' });
        await new Promise<void>((r) => (gate[id] = r)); // both jobs are inside their run at once
        log.warn(`${id} ending`);
        return { ok: true, items: 0 };
      },
    });
    sched.register(talking('one'));
    sched.register(talking('two'));
    expect(sched.runLog('one')).toEqual({ running: false, startedAt: null, lines: [] });
    expect(sched.runLog('nope')).toBeUndefined();
    await sched.trigger('one');
    await sched.trigger('two');
    await vi.waitFor(() => expect(Object.keys(gate)).toHaveLength(2));

    const running = sched.snapshot().find((j) => j.id === 'one')!;
    expect(running.activity).toBe('one working · file=a.mp4 · done=40 %');
    expect(sched.runLog('one')).toMatchObject({ running: true, lines: [{ msg: 'job started' }, { msg: 'one working', level: 'info', detail: 'file=a.mp4 · done=40 %' }] });

    gate.one!();
    gate.two!();
    await vi.waitFor(() => expect(sched.runLog('two')!.running).toBe(false));
    await vi.waitFor(() => expect(sched.runLog('one')!.running).toBe(false));
    // Each job kept its own lines, although both ran at the same time.
    expect(sched.runLog('one')!.lines.map((l) => l.msg)).toEqual(['job started', 'one working', 'one ending', 'job finished']);
    expect(sched.runLog('two')!.lines.map((l) => l.msg)).toEqual(['job started', 'two working', 'two ending', 'job finished']);
    expect(sched.snapshot().find((j) => j.id === 'one')!.activity).toBeUndefined(); // only a running job has one

    const first = sched.runLog('one')!.lines;
    await sched.trigger('one');
    await vi.waitFor(() => expect(sched.runLog('one')!.lines).not.toBe(first));
    expect(sched.runLog('one')!.lines.map((l) => l.msg)).toEqual(['job started', 'one working']);
    gate.one!();
  });

  it('records the claude usage metered inside the run, and its per-item rows', async () => {
    const db = await tmpDb();
    const sched = new JobScheduler(db, {});
    const call = { calls: 1, turns: 2, tokensIn: 1000, tokensOut: 50, costUsd: 0.25 };
    sched.register({
      id: 'metered',
      intervalMinutes: 60,
      jitterMinutes: 0,
      async run() {
        addUsage(call);
        addUsage(call);
        return { ok: false, items: 1, message: 'one failed', itemLog: [
          { key: 'A1', ok: true, ms: 1200, tokens: 1050 },
          { key: 'B2', ok: false, error: 'vault down', ms: 300, tokens: 0 },
        ] };
      },
    });
    await sched.trigger('metered');
    await vi.waitFor(() => expect(db.latestRuns(1)).toHaveLength(1));
    const spend = db.spendSince('2000-01-01')['metered']!;
    expect(spend).toMatchObject({ runs: 1, calls: 2, turns: 4, tokensIn: 2000, tokensOut: 100 });
    expect(spend.costUsd).toBeCloseTo(0.5);
    expect(spend.ms).toBeGreaterThanOrEqual(0);
    expect(db.runItems(db.latestRuns(1)[0]!.id)).toEqual([
      { key: 'A1', ok: true, ms: 1200, tokens: 1050 },
      { key: 'B2', ok: false, error: 'vault down', ms: 300, tokens: 0 },
    ]);
  });

  it('counts consecutive failures and resets on success; unknown job → false', async () => {
    const sched = new JobScheduler(await tmpDb(), {});
    const job = fakeJob([
      { ok: false, items: 0, message: 'boom' },
      { ok: false, items: 0, message: 'boom' },
      { ok: true, items: 1 },
    ]);
    sched.register(job);
    for (let i = 0; i < 3; i++) {
      await sched.trigger('fake');
      await vi.waitFor(() => expect(job.runs).toBe(i + 1));
      // wait for status write to settle before next trigger
      await vi.waitFor(() => expect(sched.snapshot()[0]!.lastRunAt).toBeDefined());
    }
    await vi.waitFor(() => expect(sched.snapshot()[0]!.consecutiveFailures).toBe(0));
    expect(await sched.trigger('nope')).toBe(false);
  });

  it('records produced notes per run in the DB, newest run first', async () => {
    const db = await tmpDb();
    const sched = new JobScheduler(db, {});
    let n = 0;
    const job: Job = {
      id: 'writer',
      intervalMinutes: 999,
      jitterMinutes: 0,
      run: async () => ({ ok: true, items: 1, notes: [`Bookmarks/Instagram/note-${n++}.md`] }),
    };
    sched.register(job);
    for (let i = 0; i < 2; i++) {
      await sched.trigger('writer');
      await vi.waitFor(() => expect(db.latestRuns().length).toBe(i + 1));
    }
    const runs = db.latestRuns();
    expect(runs[0]!.notes).toEqual(['Bookmarks/Instagram/note-1.md']); // newest first
    expect(runs[1]!.notes).toEqual(['Bookmarks/Instagram/note-0.md']);
    expect(runs[0]!.at).toBeDefined();
    expect(runs[0]!.job).toBe('writer');
  });

  it('a throwing job is recorded as a failure, not a crash', async () => {
    const sched = new JobScheduler(await tmpDb(), {});
    const job: Job = {
      id: 'boomer',
      intervalMinutes: 999,
      jitterMinutes: 0,
      run: async () => {
        throw new Error('kaput');
      },
    };
    sched.register(job);
    await sched.trigger('boomer');
    await vi.waitFor(() => {
      const snap = sched.snapshot()[0]!;
      expect(snap.lastResult?.ok).toBe(false);
      expect(snap.lastResult?.message).toBe('kaput');
      expect(snap.consecutiveFailures).toBe(1);
    });
  });

  it('threshold constant stays sane', () => {
    expect(FAILURE_ALERT_THRESHOLD).toBeGreaterThan(1);
  });

  it('pushes a failed run at once with the fix and a dashboard link, then its recovery', async () => {
    const pushes: Array<Record<string, string> & { body: string }> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      pushes.push({ ...(init?.headers as Record<string, string>), body: String(init?.body) });
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const db = await tmpDb();
    const sched = new JobScheduler(
      db,
      { url: 'https://ntfy.example/brain', dashboardUrl: 'https://brain.example/ui/jobs' },
      Math.random,
      fetchImpl,
    );
    const job = fakeJob([
      { ok: false, items: 0, message: 'Not signed in to Claude — open the dashboard and sign in.' },
      { ok: false, items: 0, message: 'Not signed in to Claude — open the dashboard and sign in.' },
      { ok: true, items: 2 },
    ]);
    sched.register(job);
    for (let i = 0; i < 3; i++) {
      await sched.trigger('fake');
      await vi.waitFor(() => expect(db.latestRuns().length).toBe(i + 1));
      await vi.waitFor(() => expect(sched.snapshot()[0]!.running).toBe(false));
    }
    // Run 1 alerts, run 2 (same error) stays quiet, run 3 announces the recovery.
    await vi.waitFor(() => expect(pushes.length).toBe(2));
    expect(pushes[0]!.Title).toBe('brain-runner: fake failed');
    expect(pushes[0]!.Priority).toBe('4');
    expect(pushes[0]!.Click).toBe('https://brain.example/ui/jobs');
    expect(pushes[0]!.body).toMatch(/^Reconnect Claude/);
    expect(pushes[1]!.Title).toBe('brain-runner: fake recovered');
    expect(pushes[1]!.Priority).toBe('2');
  });

  it('a degraded success is pushed and its warning lands in the stored message', async () => {
    const pushes: string[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      pushes.push((init?.headers as Record<string, string>).Title ?? '');
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const db = await tmpDb();
    const sched = new JobScheduler(db, { url: 'https://ntfy.example/brain' }, Math.random, fetchImpl);
    sched.register({
      id: 'audit',
      intervalMinutes: 999,
      jitterMinutes: 0,
      run: async () => ({ ok: true, items: 1, warnings: ['brain /mcp token refused'] }),
    });
    await sched.trigger('audit');
    await vi.waitFor(() => expect(pushes).toEqual(['brain-runner: audit needs attention']));
    expect(db.latestRuns()[0]!.message).toBe('⚠ brain /mcp token refused');
    expect(sched.snapshot()[0]!.lastResult?.message).toBe('⚠ brain /mcp token refused');
  });
});
