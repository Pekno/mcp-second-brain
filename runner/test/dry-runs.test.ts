import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

describe('dry-run viewer routes', () => {
  let server: Server;
  let base: string;
  let dir: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-dry-'));
    const cfg = loadConfig({ OBSIDIAN_API_URL: 'https://v.example:27124', OBSIDIAN_API_KEY: 'k', STATE_DIR: dir } as NodeJS.ProcessEnv);
    await fs.mkdir(path.join(dir, 'persona-review-dry'));
    await fs.mkdir(path.join(dir, 'consolidate-dry'));
    const p = path.join(dir, 'persona-review-dry');
    await fs.writeFile(path.join(p, 'old.md'), '# old');
    await fs.writeFile(path.join(p, 'new__sub.md'), '# new');
    await fs.writeFile(path.join(p, 'new__sub.json'), '{}');
    await fs.utimes(path.join(p, 'old.md'), new Date('2026-01-01'), new Date('2026-01-01'));
    await fs.writeFile(path.join(dir, 'secret.md'), 'outside');
    await fs.writeFile(path.join(dir, 'consolidate-dry', 'big.md'), 'x'.repeat(600 * 1024));
    const db = new RunnerDb(path.join(dir, 'runner.db'));
    server = buildDashboard(cfg, new ClaudeAuth(dir), new JobScheduler(db, {}), db).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  it('lists .md files per allowed folder, newest first; a missing folder is empty', async () => {
    const body = (await (await fetch(`${base}/dry-runs.json`)).json()) as { dirs: Array<{ dir: string; files: Array<{ name: string; size: number }> }> };
    expect(body.dirs.map((d) => d.dir)).toEqual(['persona-review-dry', 'consolidate-dry', 'veille-link-dry', 'people-ingest-dry']);
    expect(body.dirs[0]?.files.map((f) => f.name)).toEqual(['new__sub.md', 'old.md']);
    expect(body.dirs[0]?.files[1]?.size).toBe(5);
    expect(body.dirs[2]?.files).toEqual([]);
  });

  it('reads one file', async () => {
    const res = await fetch(`${base}/dry-runs/persona-review-dry/old.md`);
    const body = (await res.json()) as { name: string; mtime: string; text: string; truncated: boolean };
    expect(body).toMatchObject({ name: 'old.md', text: '# old', truncated: false });
    expect(body.mtime).toContain('2026-01-01');
  });

  it('truncates past 512 KB', async () => {
    const body = (await (await fetch(`${base}/dry-runs/consolidate-dry/big.md`)).json()) as { text: string; truncated: boolean };
    expect(body.truncated).toBe(true);
    expect(body.text.length).toBe(512 * 1024);
  });

  it.each([
    ['persona-review-dry/new__sub.json'], // not .md
    ['persona-review-dry/missing.md'],
    ['veille-link-dry/proposals.md'], // folder missing
    ['other-dir/old.md'], // not allowlisted
    ['persona-review-dry/..%2Fsecret.md'],
    ['persona-review-dry/%2e%2e%2fsecret.md'],
    ['persona-review-dry/..%5Csecret.md'],
    ['persona-review-dry/a..b.md'],
    ['persona-review-dry/.hidden.md'],
    ['persona-review-dry/a%00.md'],
    ['..%2F/secret.md'],
    ['persona-review-dry/sub%2Fold.md'],
    ['persona-review-dry/..'],
  ])('404 for %s', async (p) => {
    expect((await fetch(`${base}/dry-runs/${p}`)).status).toBe(404);
  });

  it('is GET only', async () => {
    expect((await fetch(`${base}/dry-runs/persona-review-dry/old.md`, { method: 'POST' })).status).toBe(404);
  });
});
