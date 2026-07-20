import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunnerDb } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { quotesJob } from '../src/jobs/quotes.js';

/** Job #4 — the deterministic Yahoo quote poller, exercised with an injected fetch. */

const tmpDb = async (): Promise<RunnerDb> =>
  new RunnerDb(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'runner-quotes-')), 'runner.db'));

const cfg = loadConfig({
  OBSIDIAN_API_URL: 'https://vault.example:27124',
  OBSIDIAN_API_KEY: 'k',
} as NodeJS.ProcessEnv);

const explodingFetch = (async () => {
  throw new Error('fetch must not be called');
}) as typeof fetch;

/** A Yahoo chart payload with daily bars: [ISO close time, close price]. */
const chartResponse = (bars: Array<[string, number]>, currency = 'EUR'): Response =>
  new Response(
    JSON.stringify({
      chart: {
        result: [
          {
            timestamp: bars.map(([d]) => Math.floor(Date.parse(d) / 1000)),
            indicators: { quote: [{ close: bars.map(([, c]) => c) }] },
            meta: { currency },
          },
        ],
      },
    }),
    { status: 200 },
  );

describe('quotesJob', () => {
  it('has the interval shape (no atTime) and honors the configured cadence', async () => {
    const job = quotesJob(cfg, await tmpDb(), explodingFetch);
    expect(job.id).toBe('quotes');
    expect(job.intervalMinutes).toBe(60); // config default
    expect(job.atTime).toBeUndefined();
  });

  it('QUOTES_INTERVAL_MINUTES defaults to 60 and parses "0" (disabled) from env', () => {
    expect(cfg.QUOTES_INTERVAL_MINUTES).toBe(60);
    const off = loadConfig({
      OBSIDIAN_API_URL: 'https://vault.example:27124',
      OBSIDIAN_API_KEY: 'k',
      QUOTES_INTERVAL_MINUTES: '0',
    } as NodeJS.ProcessEnv);
    expect(off.QUOTES_INTERVAL_MINUTES).toBe(0);
  });

  it('is dormant (no network call) while no instrument has a yahoo_symbol', async () => {
    const db = await tmpDb();
    let res = await quotesJob(cfg, db, explodingFetch).run();
    expect(res).toMatchObject({ ok: true, items: 0 });
    expect(res.message).toContain('dormant');

    db.upsertInstrument({ ticker: 'CASH', name: 'Cash', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 0 });
    res = await quotesJob(cfg, db, explodingFetch).run();
    expect(res).toMatchObject({ ok: true, items: 0 });
  });

  it('fetches a shared symbol once and snapshots both lines — same fund, two envelopes', async () => {
    const db = await tmpDb();
    db.upsertAccount({ id: 'pea', label: 'PEA', kind: 'pea', currency: 'EUR', managed: 0 });
    db.upsertAccount({ id: 'av', label: 'AV', kind: 'av', currency: 'EUR', managed: 0 });
    db.upsertInstrument({ ticker: 'PEA:PSP5', name: 'S&P', isin: 'FR0011871128', yahooSymbol: 'PSP5.PA', bucket: 'US', role: '', watch: 0, account: 'pea' });
    db.upsertInstrument({ ticker: 'AV:PSP5', name: 'S&P', isin: 'FR0011871128', yahooSymbol: 'PSP5.PA', bucket: 'US', role: '', watch: 0, account: 'av' });
    let calls = 0;
    const stub = (async (url: string | URL | Request) => {
      if (!String(url).includes('/v8/finance/chart/PSP5.PA')) throw new Error(`unexpected fetch: ${String(url)}`);
      calls++;
      return chartResponse([['2026-07-16T16:00:00Z', 51.5]]);
    }) as typeof fetch;

    const res = await quotesJob(cfg, db, stub).run();
    expect(calls).toBe(1); // one quote, not one per holder
    expect(res).toMatchObject({ ok: true, items: 2 });
    expect(db.snapshots().map((s) => s.ticker).sort()).toEqual(['AV:PSP5', 'PEA:PSP5']);
    expect(db.snapshots().every((s) => s.price === 51.5)).toBe(true);
  });

  it('upserts one snapshot per symbol-bearing instrument (watchlist included), skipping the rest', async () => {
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'PSP5', name: 'S&P', isin: '', yahooSymbol: 'PSP5.PA', bucket: 'US', role: '', watch: 0 });
    db.upsertInstrument({ ticker: 'WSEM', name: 'Piste', isin: '', yahooSymbol: 'WSEM.PA', bucket: 'Europe', role: '', watch: 1 });
    db.upsertInstrument({ ticker: 'CASH', name: 'Cash', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 0 });
    const stub = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('/v8/finance/chart/PSP5.PA')) return chartResponse([['2026-07-15T16:00:00Z', 50], ['2026-07-16T16:00:00Z', 51.5]]);
      if (u.includes('/v8/finance/chart/WSEM.PA')) return chartResponse([['2026-07-16T16:00:00Z', 4.32]]);
      throw new Error(`unexpected fetch: ${u}`);
    }) as typeof fetch;

    const res = await quotesJob(cfg, db, stub).run();
    expect(res).toMatchObject({ ok: true, items: 2 });
    expect(db.snapshots()).toEqual(
      expect.arrayContaining([
        { date: '2026-07-16', ticker: 'PSP5', price: 51.5, currency: 'EUR', source: 'yahoo' },
        { date: '2026-07-16', ticker: 'WSEM', price: 4.32, currency: 'EUR', source: 'yahoo' },
      ]),
    );
    expect(db.snapshots()).toHaveLength(2); // CASH skipped

    // Re-run: same (date,ticker) rows are overwritten, never duplicated.
    await quotesJob(cfg, db, stub).run();
    expect(db.snapshots()).toHaveLength(2);
  });

  it("stamps the snapshot with the bar's own trading date, so a weekend run rewrites Friday", async () => {
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'PSP5', name: 'S&P', isin: '', yahooSymbol: 'PSP5.PA', bucket: '', role: '', watch: 0 });
    // Friday 2026-07-10 is the last bar Yahoo returns over a weekend.
    const stub = (async () => chartResponse([['2026-07-10T16:00:00Z', 49.9]])) as typeof fetch;

    const res = await quotesJob(cfg, db, stub).run();
    expect(res.items).toBe(1);
    expect(db.snapshots()).toEqual([{ date: '2026-07-10', ticker: 'PSP5', price: 49.9, currency: 'EUR', source: 'yahoo' }]);
  });

  it('keeps ok:true on a partial failure and names the losers in the message', async () => {
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'PSP5', name: 'S&P', isin: '', yahooSymbol: 'PSP5.PA', bucket: '', role: '', watch: 0 });
    db.upsertInstrument({ ticker: 'WSEM', name: 'Piste', isin: '', yahooSymbol: 'WSEM.PA', bucket: '', role: '', watch: 1 });
    const stub = (async (url: string | URL | Request) =>
      String(url).includes('PSP5.PA')
        ? chartResponse([['2026-07-16T16:00:00Z', 51.5]])
        : new Response('blocked', { status: 403 })) as typeof fetch;

    const res = await quotesJob(cfg, db, stub).run();
    expect(res.ok).toBe(true);
    expect(res.items).toBe(1);
    expect(res.message).toContain('1/2');
    expect(res.message).toContain('WSEM');
  });

  it('reports ok:false only when every fetch fails (Yahoo blocking the IP)', async () => {
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'PSP5', name: 'S&P', isin: '', yahooSymbol: 'PSP5.PA', bucket: '', role: '', watch: 0 });
    const stub = (async () => new Response('blocked', { status: 403 })) as typeof fetch;

    const res = await quotesJob(cfg, db, stub).run();
    expect(res).toMatchObject({ ok: false, items: 0 });
    expect(res.message).toContain('1/1');
    expect(db.snapshots()).toHaveLength(0);
  });
});
