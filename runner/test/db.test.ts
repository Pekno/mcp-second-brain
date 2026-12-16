import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { RunnerDb } from '../src/db.js';

const tmpDb = async (): Promise<RunnerDb> =>
  new RunnerDb(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'runner-db-')), 'runner.db'));

describe('RunnerDb', () => {
  it('boots the schema and seeds default settings once', async () => {
    const db = await tmpDb();
    expect(JSON.parse(db.getSetting('reddit_subs')!)).toEqual(['vossous', 'vosfinances']);
    db.setSetting('reddit_subs', '["custom"]');
    expect(JSON.parse(db.getSetting('reddit_subs')!)).toEqual(['custom']);
  });

  it('enforces transaction constraints at the SQL layer', async () => {
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'AI', name: 'Air Liquide', isin: '', yahooSymbol: 'AI.PA', bucket: 'Europe', role: '', watch: 0 });
    const base = { at: '2026-07-01', ticker: 'AI', quantity: 1, unitPrice: 170, fees: 0, note: '' };
    expect(() => db.addTransaction({ ...base, side: 'hold' as 'buy' })).toThrow();
    expect(() => db.addTransaction({ ...base, side: 'buy', quantity: 0 })).toThrow();
    db.addTransaction({ ...base, side: 'buy' });
    expect(db.transactions()).toHaveLength(1);
  });

  it('upsertInstrument updates in place; upsertSnapshot overwrites the day', async () => {
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'AI', name: 'old', isin: '', yahooSymbol: '', bucket: 'Europe', role: '', watch: 0 });
    db.upsertInstrument({ ticker: 'AI', name: 'Air Liquide', isin: 'FR0000120073', yahooSymbol: 'AI.PA', bucket: 'Europe', role: '', watch: 0 });
    expect(db.instruments()).toHaveLength(1);
    expect(db.instruments()[0]!.name).toBe('Air Liquide');

    db.upsertSnapshot({ date: '2026-07-16', ticker: 'AI', price: 170, currency: 'EUR', source: 'a' });
    db.upsertSnapshot({ date: '2026-07-16', ticker: 'AI', price: 171, currency: 'EUR', source: 'b' });
    expect(db.snapshots()).toHaveLength(1);
    expect(db.snapshots()[0]!.price).toBe(171);
  });

  it('jobStats derives totals and trailing consecutive failures from run history', async () => {
    const db = await tmpDb();
    db.recordRun('j', '2026-07-14T10:00:00Z', { ok: true, items: 3, notes: ['A.md'] });
    db.recordRun('j', '2026-07-15T10:00:00Z', { ok: false, items: 0, message: 'boom' });
    db.recordRun('j', '2026-07-16T10:00:00Z', { ok: false, items: 0, message: 'boom' });
    const s = db.jobStats('j');
    expect(s.totalItems).toBe(3);
    expect(s.consecutiveFailures).toBe(2);
    expect(s.lastRunAt).toBe('2026-07-16T10:00:00Z');
    expect(s.lastResult?.ok).toBe(false);
    expect(db.jobStats('other').totalItems).toBe(0);
  });

  it('imports the legacy jobs.json once, preserving totals, notes and failure streak', async () => {
    const db = await tmpDb();
    const legacy = {
      'instagram-bookmarks': {
        totalItems: 7,
        consecutiveFailures: 1,
        lastRunAt: '2026-07-15T08:00:00Z',
        lastResult: { ok: false, items: 0, message: 'ig down' },
        recentNotes: [
          { path: 'Bookmarks/Instagram/b.md', at: '2026-07-14T08:00:00Z' },
          { path: 'Bookmarks/Instagram/a.md', at: '2026-07-13T08:00:00Z' },
        ],
      },
    };
    db.importLegacyStatus(legacy);
    const s = db.jobStats('instagram-bookmarks');
    expect(s.totalItems).toBe(7); // 2 note-runs + remainder row of 5
    expect(s.consecutiveFailures).toBe(1);
    const notePaths = db.latestRuns().flatMap((r) => r.notes);
    expect(notePaths).toContain('Bookmarks/Instagram/a.md');
    expect(notePaths).toContain('Bookmarks/Instagram/b.md');

    db.importLegacyStatus(legacy); // second boot: no-op
    expect(db.jobStats('instagram-bookmarks').totalItems).toBe(7);
  });

  it('adds the telemetry columns to a job_runs table that predates them, keeping its rows', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'runner-db-')), 'runner.db');
    const old = new Database(file);
    old.exec(`CREATE TABLE job_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, at TEXT NOT NULL,
      ok INTEGER NOT NULL, items INTEGER NOT NULL DEFAULT 0, message TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '[]');
      INSERT INTO job_runs (job, at, ok, items) VALUES ('j', '2026-12-01T00:00:00Z', 1, 4);`);
    old.close();
    const db = new RunnerDb(file);
    db.recordRun('j', '2026-12-02T00:00:00Z', { ok: true, items: 1 }, { ms: 900, calls: 1, turns: 1, tokensIn: 7, tokensOut: 3, costUsd: 0 });
    expect(db.jobStats('j').totalItems).toBe(5);
    expect(db.spendSince('2026-11-01')['j']).toMatchObject({ runs: 2, ms: 900, tokensIn: 7 });
    expect(db.spendSince('2026-12-02')['j']).toMatchObject({ runs: 1 });
    db.close();
  });
});
