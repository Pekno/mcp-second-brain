import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunnerDb } from '../src/db.js';
import type { Snapshot, Transaction } from '../src/db.js';
import {
  accountViews,
  composePortfolioJson,
  derivePositions,
  positionViews,
  quantitiesAsOf,
  investedSeries,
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

  it('plots every dated price event — trade days included — at the quantity held then', () => {
    const snaps: Snapshot[] = [
      { date: '2026-01-10', ticker: 'PSP5', price: 52, currency: 'EUR', source: '' },
      { date: '2026-02-10', ticker: 'PSP5', price: 60, currency: 'EUR', source: '' },
      { date: '2026-02-10', ticker: 'PCEU', price: 42, currency: 'EUR', source: '' },
    ];
    expect(valueSeries(ledger, snaps)).toEqual([
      { date: '2026-01-05', total: 10 * 50 }, // ← the opening buy: its own unit price prices the day
      { date: '2026-01-10', total: 10 * 52 },
      { date: '2026-02-05', total: 20 * 55 + 5 * 40 }, // a versement steps the curve up on its date
      { date: '2026-02-10', total: 20 * 60 + 5 * 42 },
    ]);
  });

  it('carries a sparsely quoted line forward instead of dropping it between its quotes', () => {
    // The real shape of a gestion-pilotée contract: a daily-quoted ETF beside a monthly FCPR.
    const mixed = [tx('2026-01-05', 'ETF', 'buy', 10, 50), tx('2026-01-05', 'FCPR', 'buy', 4, 100)];
    const snaps: Snapshot[] = [
      { date: '2026-01-31', ticker: 'ETF', price: 50, currency: 'EUR', source: '' },
      { date: '2026-01-31', ticker: 'FCPR', price: 100, currency: 'EUR', source: '' },
      { date: '2026-02-01', ticker: 'ETF', price: 51, currency: 'EUR', source: '' }, // FCPR silent
      { date: '2026-02-28', ticker: 'FCPR', price: 104, currency: 'EUR', source: '' },
    ];
    expect(valueSeries(mixed, snaps)).toEqual([
      { date: '2026-01-05', total: 10 * 50 + 4 * 100 },
      { date: '2026-01-31', total: 10 * 50 + 4 * 100 },
      { date: '2026-02-01', total: 10 * 51 + 4 * 100 }, // ← 910, not 510: the FCPR keeps its price
      { date: '2026-02-28', total: 10 * 51 + 4 * 104 },
    ]);
  });

  it('tracks money in alongside value, so a versement is not read as a gain', () => {
    const dates = valueSeries(ledger, []).map((p) => p.date);
    expect(investedSeries(ledger, dates)).toEqual([
      { date: '2026-01-05', total: 10 * 50 },
      { date: '2026-02-05', total: 10 * 50 + 10 * 55 + 5 * 40 },
    ]);
    // Restricted to one line, it is that line's own cost basis.
    expect(investedSeries(ledger, ['2026-02-05'], new Set(['PCEU']))).toEqual([{ date: '2026-02-05', total: 200 }]);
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

describe('accounts', () => {
  /**
   * Verbatim from the Insurer Retirement PER relevé de situation of 20/07/2026, US Equity Fund
   * (IE00B4L5Y983): every operation since inception — versements, arbitrages, and the management
   * fees the provider takes as negative parts. This is the load-bearing check that a gestion-pilotée
   * contract needs no special-casing: replaying it must reproduce the insurer's own stated figures.
   */
  const USFUND: Array<[string, 'buy' | 'sell', number, number]> = [
    ['2026-01-02', 'buy', 5.47209, 116.5],
    ['2026-01-16', 'buy', 0.07281, 117.42],
    ['2026-02-11', 'buy', 19.08234, 117.91],
    ['2026-02-13', 'buy', 0.96699, 116.34],
    ['2026-03-13', 'buy', 1.00071, 112.42],
    ['2026-03-20', 'sell', 0.03324, 110.23], // frais de gestion sur UC
    ['2026-04-15', 'buy', 0.95154, 118.23],
    ['2026-05-13', 'buy', 0.91026, 123.59],
    ['2026-06-05', 'buy', 12.24189, 122.53],
    ['2026-06-15', 'buy', 0.89856, 125.2],
    ['2026-06-19', 'sell', 0.05196, 124.51], // frais de gestion sur UC
    ['2026-07-02', 'sell', 0.38325, 124.07], // arbitrage de gestion pilotée
  ];

  const seed = async (): Promise<RunnerDb> => {
    const db = await tmpDb();
    db.upsertAccount({ id: 'per', label: 'Insurer Retirement PER', kind: 'per', currency: 'EUR', managed: 1 });
    db.upsertAccount({ id: 'pea', label: 'PEA', kind: 'pea', currency: 'EUR', managed: 0 });
    db.upsertInstrument({ ticker: 'USFUND', name: 'US Equity Fund', isin: 'IE00B4L5Y983', yahooSymbol: '0P0000TEST.F', bucket: 'US', role: '', watch: 0, account: 'per' });
    db.upsertInstrument({ ticker: 'PSP5', name: 'Amundi PEA S&P 500', isin: '', yahooSymbol: 'PSP5.PA', bucket: 'US', role: '', watch: 0, account: 'pea' });
    for (const [at, side, quantity, unitPrice] of USFUND) {
      db.addTransaction({ at, ticker: 'USFUND', side, quantity, unitPrice, fees: 0, note: '' });
    }
    db.addTransaction({ at: '2026-01-05', ticker: 'PSP5', side: 'buy', quantity: 10, unitPrice: 50, fees: 0, note: '' });
    // Valeur de part du 17/07 (relevé) for the fund; a Yahoo close for the PEA line.
    db.upsertSnapshot({ date: '2026-07-20', ticker: 'USFUND', price: 123.43, currency: 'EUR', source: 'releve' });
    db.upsertSnapshot({ date: '2026-07-20', ticker: 'PSP5', price: 55, currency: 'EUR', source: 'yahoo' });
    return db;
  };

  it('replays a gestion-pilotée ledger to the provider’s own parts and PRM', async () => {
    const db = await seed();
    const v = positionViews(db.instruments(), db.transactions(), db.snapshots()).find((x) => x.ticker === 'USFUND')!;
    expect(v.quantity).toBeCloseTo(41.12874, 5); // "Nombre de parts au 20/07/2026"
    expect(v.pru).toBeCloseTo(119.21, 2); // "Prix de revient moyen (PRM) au 20/07/2026"
    expect(v.value).toBeCloseTo(5076.52, 1); // "Valeur atteinte au 20/07/2026"
    // "+/- value sur PRM en euros" — within a few cents: the provider computes it off its PRM
    // ROUNDED to 119.21, we off the full-precision 119.2050. The gap is the rounding, nothing else.
    expect(v.pnl).toBeCloseTo(173.55, 0);
  });

  it('prices an unquotable line off its last ledger operation, never over a fresher quote', async () => {
    const db = await seed();
    // Private Equity Fund: unlisted private equity, absent from every market data source.
    // Its only valuation is the valeur de part printed on the statement, which its operations carry.
    db.upsertInstrument({ ticker: 'PEFUND', name: 'Private Equity Fund', isin: 'FR0000000002', yahooSymbol: '', bucket: 'PE', role: '', watch: 0, account: 'per' });
    db.addTransaction({ at: '2026-01-02', ticker: 'PEFUND', side: 'buy', quantity: 1.1085, unitPrice: 115.02, fees: 0, note: 'versement initial' });
    db.addTransaction({ at: '2026-06-19', ticker: 'PEFUND', side: 'sell', quantity: 0.01068, unitPrice: 116.21, fees: 0, note: 'frais' });
    db.addTransaction({ at: '2026-07-03', ticker: 'PEFUND', side: 'buy', quantity: 0.25455, unitPrice: 116.21, fees: 0, note: 'arbitrage' });

    const views = positionViews(db.instruments(), db.transactions(), db.snapshots());
    const fcpr = views.find((v) => v.ticker === 'PEFUND')!;
    expect(fcpr.latestPrice).toBe(116.21);
    expect(fcpr.latestPriceDate).toBe('2026-07-03'); // the most recent operation, not the oldest
    expect(fcpr.quantity).toBeCloseTo(1.1085 - 0.01068 + 0.25455, 5);
    expect(fcpr.value).toBeCloseTo(fcpr.quantity * 116.21, 5);

    // The quoted line keeps its snapshot: it is dated after the line's last operation.
    expect(views.find((v) => v.ticker === 'USFUND')!.latestPrice).toBe(123.43);
  });

  it('ignores a stored quote on a line that has no quote symbol', async () => {
    const db = await seed();
    db.upsertInstrument({ ticker: 'PEFUND', name: 'Private Equity Fund', isin: 'FR0000000002', yahooSymbol: '', bucket: 'PE', role: '', watch: 0, account: 'per' });
    db.addTransaction({ at: '2026-12-11', ticker: 'PEFUND', side: 'buy', quantity: 1, unitPrice: 119.31, fees: 0, note: '' });
    // What the audit used to write back every day: July's price under a fresh date.
    db.upsertSnapshot({ date: '2026-12-17', ticker: 'PEFUND', price: 116.21, currency: 'EUR', source: 'yahoo' });

    expect(db.snapshots().some((s) => s.ticker === 'PEFUND')).toBe(false);
    const fcpr = positionViews(db.instruments(), db.transactions(), db.snapshots()).find((v) => v.ticker === 'PEFUND')!;
    expect(fcpr.latestPrice).toBe(119.31);
    expect(fcpr.latestPriceDate).toBe('2026-12-11');
    // The value curve reads the same prices, so its last point is the ledger's too.
    expect(valueSeries(db.transactions(), db.snapshots(), new Set(['PEFUND'])).at(-1)).toEqual({ date: '2026-12-11', total: 119.31 });
  });

  it('lets a ledger operation newer than the last quote take over; the quote wins the same day', async () => {
    const db = await seed();
    const price = (): number | null =>
      positionViews(db.instruments(), db.transactions(), db.snapshots()).find((v) => v.ticker === 'USFUND')!.latestPrice;
    // Same day as the 07-20 quote: the quote stands.
    db.addTransaction({ at: '2026-07-20', ticker: 'USFUND', side: 'buy', quantity: 0.1, unitPrice: 120, fees: 0, note: '' });
    expect(price()).toBe(123.43);
    // The feed stopped on 07-20; September's statement carries a fresher valeur de part.
    db.addTransaction({ at: '2026-09-18', ticker: 'USFUND', side: 'sell', quantity: 0.01, unitPrice: 126.5, fees: 0, note: 'frais' });
    expect(price()).toBe(126.5);
    // Free units recorded at 0 are not a price: neither the table nor the curve may value the line at 0.
    db.addTransaction({ at: '2026-10-01', ticker: 'USFUND', side: 'buy', quantity: 1, unitPrice: 0, fees: 0, note: 'attribution gratuite' });
    expect(price()).toBe(126.5);
    const last = valueSeries(db.transactions(), db.snapshots(), new Set(['USFUND'])).at(-1)!;
    expect(last.date).toBe('2026-09-18');
    expect(last.total).toBeGreaterThan(0);
  });

  it('leaves internal rows out of net money in, not out of the positions', async () => {
    const db = await seed();
    const view = (): { invested: number; quantity: number; pru: number | null } => {
      const txs = db.transactions();
      const views = positionViews(db.instruments(), txs, db.snapshots());
      const v = views.find((x) => x.ticker === 'USFUND')!;
      return { invested: accountViews(db.accounts(), views, txs).find((a) => a.id === 'per')!.invested, quantity: v.quantity, pru: v.pru };
    };
    const before = view();
    // Flag the relevé's two management fees and its arbitrage sell, then add a reinvested coupon.
    for (const t of db.transactions().filter((x) => x.ticker === 'USFUND' && x.side === 'sell')) {
      db.updateTransaction({ ...t, internal: true });
    }
    const flagged = view();
    // Net money in is now the versements alone: every buy of the relevé.
    const versements = USFUND.reduce((n, [, side, q, p]) => n + (side === 'buy' ? q * p : 0), 0);
    expect(flagged.invested).toBeCloseTo(versements, 5);
    expect(flagged.quantity).toBe(before.quantity);
    expect(flagged.pru).toBe(before.pru);

    db.addTransaction({ at: '2026-07-10', ticker: 'USFUND', side: 'buy', quantity: 0.05, unitPrice: 124, fees: 0, note: 'coupon réinvesti', internal: true });
    expect(view().invested).toBeCloseTo(versements, 5);
    expect(view().quantity).toBeCloseTo(before.quantity + 0.05, 5);
    expect(investedSeries(db.transactions(), ['2026-07-20'], new Set(['USFUND']))[0]!.total).toBeCloseTo(versements, 5);
  });

  it('derives net money in from the ledger — arbitrages net out, fees do not', async () => {
    const db = await seed();
    const views = positionViews(db.instruments(), db.transactions(), db.snapshots());
    const per = accountViews(db.accounts(), views, db.transactions()).find((a) => a.id === 'per')!;
    // Σ buys − Σ sells across the American Convictions lines of the relevé.
    const expected = USFUND.reduce((n, [, side, q, p]) => n + (side === 'buy' ? q * p : -q * p), 0);
    expect(per.invested).toBeCloseTo(expected, 5);
    expect(per.pnl).toBeCloseTo(5076.52 - expected, 1);
    expect(per.lines).toBe(1);
  });

  it('counts a sell fee as a cost: the sale returns amount − fees', async () => {
    const db = await seed();
    db.addTransaction({ at: '2026-02-01', ticker: 'PSP5', side: 'buy', quantity: 2, unitPrice: 50, fees: 1.5, note: '' });
    db.addTransaction({ at: '2026-03-01', ticker: 'PSP5', side: 'sell', quantity: 4, unitPrice: 60, fees: 0.8, note: '' });
    const txs = db.transactions();
    const pea = accountViews(db.accounts(), positionViews(db.instruments(), txs, db.snapshots()), txs).find((a) => a.id === 'pea')!;
    const expected = 10 * 50 + (2 * 50 + 1.5) - (4 * 60 - 0.8);
    expect(pea.invested).toBeCloseTo(expected, 5);
    expect(investedSeries(txs, ['2026-03-01'], new Set(['PSP5']))[0]!.total).toBeCloseTo(expected, 5);
  });

  it('invents no P&L for an account nothing was invested in', async () => {
    const db = await tmpDb();
    db.upsertAccount({ id: 'cto', label: 'CTO', kind: 'cto', currency: 'EUR', managed: 0 });
    const empty = accountViews(db.accounts(), [], [])[0]!;
    expect(empty.invested).toBe(0);
    expect(empty.pnl).toBeNull();
  });

  it('cuts the value series down to one envelope', async () => {
    const db = await seed();
    const all = valueSeries(db.transactions(), db.snapshots());
    const pea = valueSeries(db.transactions(), db.snapshots(), new Set(['PSP5']));
    expect(all.at(-1)!.total).toBeCloseTo(5076.52 + 550, 1);
    // The PEA line alone: priced at its own buy on trade day, then at the snapshot.
    expect(pea).toEqual([
      { date: '2026-01-05', total: 500 },
      { date: '2026-07-20', total: 550 },
    ]);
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
