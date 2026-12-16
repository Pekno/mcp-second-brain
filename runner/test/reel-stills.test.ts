import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reelStillsJob } from '../src/jobs/reel-stills.js';
import { loadConfig } from '../src/config.js';
import { JobScheduler } from '../src/scheduler.js';
import { RunnerDb } from '../src/db.js';
import type { VaultClient } from '../src/vault.js';

describe('reel-stills (manual backfill)', () => {
  const setup = async (files: string[], max?: number, failCode?: string) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-stills-'));
    const cfg = loadConfig({ OBSIDIAN_API_URL: 'https://v:1', OBSIDIAN_API_KEY: 'k', STATE_DIR: stateDir } as NodeJS.ProcessEnv);
    const put: string[] = [];
    const got: string[] = [];
    const vault = {
      list: async () => files,
      getBinary: async (p: string) => (got.push(p), new Uint8Array([1])),
      putBinary: async (p: string) => void put.push(p),
    } as unknown as VaultClient;
    const exec = async (file: string, args: string[]) => {
      if (file === 'ffmpeg') {
        if (failCode && args.some((a) => a.includes(failCode))) throw new Error('bad video');
        await fs.writeFile(args.at(-1)!, 'jpg');
      }
      return { stdout: '6\n' };
    };
    return { job: reelStillsJob(cfg, vault, exec, max), put, got };
  };

  it('skips videos that already have a jpg and uploads the rest', async () => {
    const { job, put } = await setup(['a.mp4', 'a.jpg', 'b.mp4', 'c.mp4']);
    const r = await job.run();
    expect(put).toEqual(['Bookmarks/Instagram/media/b.jpg', 'Bookmarks/Instagram/media/c.jpg']);
    expect(r).toMatchObject({ ok: true, items: 2 });
    const again = await (await setup(['a.mp4', 'a.jpg', 'b.mp4', 'b.jpg'])).job.run();
    expect(again.items).toBe(0);
  });

  it('respects the per-run cap and reports a failing file without stopping', async () => {
    const { job, put, got } = await setup(['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4'], 3, 'still-b');
    const r = await job.run();
    expect(got).toHaveLength(3);
    expect(put).toEqual(['Bookmarks/Instagram/media/a.jpg', 'Bookmarks/Instagram/media/c.jpg']);
    expect(r).toMatchObject({ ok: false, items: 2 });
    expect(r.itemLog!.map((i) => [i.key, i.ok])).toEqual([['a', true], ['b', false], ['c', true]]);
    expect(r.message).toContain('1 left');
  });

  it('is never armed by the scheduler, only by hand', async () => {
    const { job } = await setup([]);
    expect(job.manual).toBe(true);
    const db = new RunnerDb(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'runner-db-')), 'r.db'));
    const sched = new JobScheduler(db);
    sched.register(job);
    await sched.start();
    expect(sched.snapshot()[0]!.nextRunAt).toBeUndefined();
    expect(await sched.trigger('reel-stills')).toBe(true);
  });
});
