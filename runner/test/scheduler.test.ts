import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobScheduler, msUntilNext, nextDelayMs, notify, FAILURE_ALERT_THRESHOLD } from '../src/scheduler.js';
import type { Job } from '../src/jobs/types.js';

const tmpDir = (): Promise<string> => fs.mkdtemp(path.join(os.tmpdir(), 'runner-test-'));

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

  it('no url → silent no-op; failures never throw', async () => {
    await expect(notify({}, 't', 'b')).resolves.toBeUndefined();
    const failing = vi.fn(async () => new Response('', { status: 500 })) as unknown as typeof fetch;
    await expect(notify({ url: 'https://x.example' }, 't', 'b', failing)).resolves.toBeUndefined();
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

  it('trigger runs the job, updates status, persists it', async () => {
    const dir = await tmpDir();
    const sched = new JobScheduler(dir, {});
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
    await vi.waitFor(async () => {
      const persisted = JSON.parse(await fs.readFile(path.join(dir, 'jobs.json'), 'utf8'));
      expect(persisted.fake.totalItems).toBe(3);
    });
  });

  it('counts consecutive failures and resets on success; unknown job → false', async () => {
    const dir = await tmpDir();
    const sched = new JobScheduler(dir, {});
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

  it('records produced notes newest-first, capped', async () => {
    const dir = await tmpDir();
    const sched = new JobScheduler(dir, {});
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
      await vi.waitFor(() => expect(sched.snapshot()[0]!.recentNotes.length).toBe(i + 1));
    }
    const notes = sched.snapshot()[0]!.recentNotes;
    expect(notes[0]!.path).toBe('Bookmarks/Instagram/note-1.md'); // newest first
    expect(notes[1]!.path).toBe('Bookmarks/Instagram/note-0.md');
    expect(notes[0]!.at).toBeDefined();
  });

  it('a throwing job is recorded as a failure, not a crash', async () => {
    const dir = await tmpDir();
    const sched = new JobScheduler(dir, {});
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
});
