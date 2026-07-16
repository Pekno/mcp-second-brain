import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunnerDb } from '../src/db.js';
import type { Snapshot, Transaction } from '../src/db.js';
import {
  composePortfolioJson,
  derivePositions,
  positionViews,
  quantitiesAsOf,
  valueSeries,
} from '../src/portfolio.js';

const tmpDb = async (): Promise<RunnerDb> =>
  new RunnerDb(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'runner-db-')), 'runner.db'));

let txId = 0;
const tx = (at: string, ticker: string, side: 'buy' | 'sell', quantity: number, unitPrice: number, fees = 0): Transaction => ({
  id: ++txId,
  at,
  ticker,
  side,
  quantity,
  unitPrice,
  fees,
  note: '',
});

describe('derivePositions', () => {
  it('PRU is the weighted average of buys, fees included', () => {
    const p = derivePositions([
      tx('2026-01-05', 'PSP5', 'buy', 10, 50, 2), // cost 502
      tx('2026-02-05', 'PSP5', 'buy', 10, 60), // cost 600 → 1102 / 20
    ]).get('PSP5')!;
    expect(p.quantity).toBe(20);
    expect(p.pru).toBeCloseTo(55.1, 5);
    expect(p.detenu).toBe(true);
  });

  it('sells reduce quantity but never move the PRU; closing a line resets it', () => {
    const partial = derivePositions([
      tx('2026-01-05', 'AI', 'buy', 4, 100),
      tx('2026-03-05', 'AI', 'sell', 2, 150),
    ]).get('AI')!;
    expect(partial.quantity).toBe(2);
    expect(partial.pru).toBe(100);

    const closed = derivePositions([
      tx('2026-01-05', 'AI', 'buy', 4, 100),
      tx('2026-03-05', 'AI', 'sell', 4, 150),
      tx('2026-04-05', 'AI', 'buy', 1, 180), // re-entry starts a fresh PRU
    ]).get('AI')!;
    expect(closed.quantity).toBe(1);
    expect(closed.pru).toBe(180);
  });
});

describe('quantitiesAsOf / valueSeries', () => {
  const ledger = [
    tx('2026-01-05', 'PSP5', 'buy', 10, 50),
    tx('2026-02-05', 'PSP5', 'buy', 10, 55),
    tx('2026-02-05', 'PCEU', 'buy', 5, 40),
  ];

  it('quantity as of a date only counts transactions up to it', () => {
    expect(quantitiesAsOf(ledger, '2026-01-31').get('PSP5')).toBe(10);
    expect(quantitiesAsOf(ledger, '2026-02-05').get('PSP5')).toBe(20);
    expect(quantitiesAsOf(ledger, '2026-01-31').get('PCEU')).toBeUndefined();
  });

  it('total value per snapshot date uses the quantity held on that date', () => {
    const snaps: Snapshot[] = [
      { date: '2026-01-10', ticker: 'PSP5', price: 52, currency: 'EUR', source: '' },
      { date: '2026-02-10', ticker: 'PSP5', price: 60, currency: 'EUR', source: '' },
      { date: '2026-02-10', ticker: 'PCEU', price: 42, currency: 'EUR', source: '' },
    ];
    expect(valueSeries(ledger, snaps)).toEqual([
      { date: '2026-01-10', total: 10 * 52 },
      { date: '2026-02-10', total: 20 * 60 + 5 * 42 },
    ]);
  });
});

describe('positionViews', () => {
  it('joins latest snapshot and computes latent P&L', async () => {
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'PSP5', name: 'S&P', isin: '', yahooSymbol: 'PSP5.PA', bucket: 'US', role: '', watch: 0 });
    const views = positionViews(
      db.instruments(),
      [tx('2026-01-05', 'PSP5', 'buy', 10, 50)],
      [
        { date: '2026-01-10', ticker: 'PSP5', price: 52, currency: 'EUR', source: '' },
        { date: '2026-02-10', ticker: 'PSP5', price: 55, currency: 'EUR', source: '' },
      ],
    );
    const v = views[0]!;
    expect(v.latestPrice).toBe(55);
    expect(v.latestPriceDate).toBe('2026-02-10');
    expect(v.value).toBe(550);
    expect(v.pnl).toBeCloseTo(50, 5);
    expect(v.pnlPct).toBeCloseTo(10, 5);
  });
});

describe('composePortfolioJson', () => {
  it('produces the claude-pea shape: profile + derived positions + sources', async () => {
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'PSP5', name: 'Amundi PEA S&P 500', isin: 'FR0011871128', yahooSymbol: 'PSP5.PA', bucket: 'US', role: 'coeur US', watch: 0 });
    db.upsertInstrument({ ticker: 'WSEM', name: 'Some piste', isin: '', yahooSymbol: 'WSEM.PA', bucket: 'Europe', role: 'piste', watch: 1 });
    db.addTransaction({ at: '2026-01-05', ticker: 'PSP5', side: 'buy', quantity: 61, unitPrice: 51.984, fees: 0, note: '' });
    // Two snapshots: the quote fed to the agent must be the latest one.
    db.upsertSnapshot({ date: '2026-01-09', ticker: 'PSP5', price: 51.2, currency: 'EUR', source: 'yahoo' });
    db.upsertSnapshot({ date: '2026-01-10', ticker: 'PSP5', price: 52.75, currency: 'EUR', source: 'yahoo' });

    const json = composePortfolioJson(db) as {
      currency: string;
      reference_allocation: unknown;
      positions: Array<Record<string, unknown>>;
      reddit_subs: string[];
      news_rss: string[];
    };
    expect(json.currency).toBe('EUR'); // seeded profile rides along…
    expect(json.reference_allocation).toBeNull(); // …and stays neutral: no benchmark unless the user sets one
    expect(json.reddit_subs).toContain('vosfinances');
    expect(json.news_rss.length).toBeGreaterThan(0);

    const held = json.positions.find((p) => p.ticker === 'PSP5')!;
    expect(held).toMatchObject({ detenu: true, quantite: 61, pru: 51.984, yahoo_symbol: 'PSP5.PA', bucket: 'US' });
    expect(held.quote).toEqual({ price: 52.75, currency: 'EUR', as_of: '2026-01-10', source: 'yahoo' });
    const piste = json.positions.find((p) => p.ticker === 'WSEM')!;
    expect(piste).toMatchObject({ detenu: false, quantite: null, pru: null, quote: null });
  });
});
