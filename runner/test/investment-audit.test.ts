import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  auditPushBody,
  collectBrief,
  investmentAuditJob,
  summaryFromReport,
} from '../src/jobs/investment-audit.js';
import { loadConfig } from '../src/config.js';
import { ClaudeAuth } from '../src/claude.js';
import { RunnerDb } from '../src/db.js';
import { composePortfolioJson } from '../src/portfolio.js';
import type { VaultClient } from '../src/vault.js';

const baseEnv = {
  OBSIDIAN_API_URL: 'https://vault.example:27124',
  OBSIDIAN_API_KEY: 'k',
  INVEST_TIME: '19:30',
};

const tmpDb = async (): Promise<RunnerDb> =>
  new RunnerDb(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'runner-db-')), 'runner.db'));

// Neither the weekend skip nor the dormant path may ever reach the vault or Claude.
const explodingVault = new Proxy({}, { get: () => () => { throw new Error('vault must not be touched'); } }) as VaultClient;

const jobFor = async (db: RunnerDb) => {
  const cfg = loadConfig(baseEnv as NodeJS.ProcessEnv);
  return investmentAuditJob(cfg, explodingVault, new ClaudeAuth(cfg.STATE_DIR), db);
};

afterEach(() => vi.useRealTimers());

describe('investment-audit job', () => {
  it('is scheduled daily at INVEST_TIME', async () => {
    const job = await jobFor(await tmpDb());
    expect(job.id).toBe('investment-audit');
    expect(job.atTime).toBe('19:30');
  });

  it('rejects a malformed INVEST_TIME at config load', () => {
    expect(() => loadConfig({ ...baseEnv, INVEST_TIME: '25:99' } as NodeJS.ProcessEnv)).toThrow('INVEST_TIME');
  });

  it('skips weekends without touching Claude or the vault', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-18T19:30:00'), toFake: ['Date'] }); // a Saturday
    const result = await (await jobFor(await tmpDb())).run();
    expect(result.ok).toBe(true);
    expect(result.items).toBe(0);
    expect(result.message).toContain('weekend');
  });

  /** A Thursday with one held position, a config of our own, and optional brain settings. */
  const heldRun = async (env: Record<string, string>, fetchImpl?: typeof fetch) => {
    vi.useFakeTimers({ now: new Date('2026-07-16T19:30:00'), toFake: ['Date'] });
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'PSP5', name: 'held', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 0 });
    db.addTransaction({ at: '2026-07-01', ticker: 'PSP5', side: 'buy', quantity: 1, unitPrice: 10, fees: 0, note: '' });
    const cfg = loadConfig({
      ...baseEnv,
      // Own the state dir: the run reaches mkdir, and the default (/state) is not ours to create.
      STATE_DIR: await fs.mkdtemp(path.join(os.tmpdir(), 'runner-state-')),
      ...env,
    } as NodeJS.ProcessEnv);
    return investmentAuditJob(cfg, explodingVault, new ClaudeAuth(cfg.STATE_DIR), db, fetchImpl);
  };

  // Changed: was "a refused /mcp token degrades the run"; the brain now carries the report, so it fails first.
  it('without BRAIN_MCP config the run fails before Claude is spent', async () => {
    const job = await heldRun({ BRAIN_MCP_TOKEN: '', BRAIN_MCP_CLIENT_ID: '' });
    // Claude would fail with "Not signed in" here: this error proves it was never reached.
    await expect(job.run()).rejects.toThrow(/brain is required/);
  });

  it('a refused /mcp token fails the run before Claude is spent', async () => {
    const refuse = (async () => new Response('no', { status: 503 })) as typeof fetch;
    const job = await heldRun(
      { BRAIN_MCP_ISSUER: 'https://auth.invalid', BRAIN_MCP_CLIENT_ID: 'c', BRAIN_MCP_CLIENT_SECRET: 's' },
      refuse,
    );
    await expect(job.run()).rejects.toThrow(/OIDC discovery failed/);
  });

  it('runs dormant (ok, no alert) while no position is held', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-16T19:30:00'), toFake: ['Date'] }); // a Thursday
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'WSEM', name: 'piste only', isin: '', yahooSymbol: '', bucket: 'Europe', role: '', watch: 1 });
    const result = await (await jobFor(db)).run();
    expect(result.ok).toBe(true);
    expect(result.items).toBe(0);
    expect(result.message).toContain('dormant');
  });
});

describe('collectBrief (what the web-reading run is given)', () => {
  it('names what to look up and carries nothing the user owns', async () => {
    const db = await tmpDb();
    db.setSetting('profile', JSON.stringify({ objectif: 'retraite a 60 ans', risk_tolerance: 'eleve', fiscalite: 'TMI 30 %', reference_allocation: { US: 60 } }));
    db.setSetting('reddit_subs', JSON.stringify(['vosfinances']));
    db.setSetting('news_rss', JSON.stringify(['https://news.example/rss']));
    db.upsertAccount({ id: 'pea-main', label: 'PEA Broker 12345', kind: 'PEA', currency: 'EUR', managed: 0 });
    db.upsertAccount({ id: 'av-insurer', label: 'AV Insurer', kind: 'AV', currency: 'EUR', managed: 1 });
    db.upsertInstrument({ ticker: 'PSP5', name: 'Amundi S&P 500', isin: 'FR0011871128', yahooSymbol: 'PSP5.PA', bucket: 'US', role: 'coeur', watch: 0, account: 'pea-main' });
    db.upsertInstrument({ ticker: 'FEUR', name: 'Fonds euros', isin: '', yahooSymbol: '', bucket: 'Fonds euros', role: 'securite', watch: 0, account: 'av-insurer' });
    db.upsertInstrument({ ticker: 'WSEM', name: 'Semi ETF', isin: 'IE00TEST0001', yahooSymbol: 'WSEM.PA', bucket: 'Monde', role: 'satellite', watch: 1, account: 'pea-main' });
    db.addTransaction({ at: '2026-07-01', ticker: 'PSP5', side: 'buy', quantity: 317.123, unitPrice: 41.857, fees: 0, note: '' });
    db.addTransaction({ at: '2026-07-01', ticker: 'FEUR', side: 'buy', quantity: 6392.2, unitPrice: 1.0325, fees: 0, note: '' });
    db.upsertSnapshot({ date: '2026-07-15', ticker: 'PSP5', price: 47.12, currency: 'EUR', source: 'yahoo' });
    db.upsertWatchNote({ ticker: 'WSEM', introduced: '2026-07-02', introPrice: 12.3, thesis: 'capex IA', entryCondition: 'sous 11 EUR', reviewBy: '2026-07-30', status: 'watching', log: [{ date: '2026-07-02', note: 'vu' }], confidence: 'medium' });

    const portfolio = composePortfolioJson(db);
    const brief = collectBrief(portfolio, '2026-07-16');

    expect(Object.keys(brief).sort()).toEqual(['date', 'envelopes', 'instruments', 'news_rss', 'reddit_subs']);
    expect(brief.envelopes).toEqual(['AV', 'PEA']);
    expect(brief.instruments).toEqual([
      // A market quote passes; the price of the user's own last operation (a `ledger` quote) does not.
      { ticker: 'FEUR', name: 'Fonds euros', isin: '', yahoo_symbol: '', bucket: 'Fonds euros', quote: null, refresh_quote: false },
      { ticker: 'PSP5', name: 'Amundi S&P 500', isin: 'FR0011871128', yahoo_symbol: 'PSP5.PA', bucket: 'US', quote: { price: 47.12, currency: 'EUR', as_of: '2026-07-15', source: 'yahoo' }, refresh_quote: true },
      { ticker: 'WSEM', name: 'Semi ETF', isin: 'IE00TEST0001', yahoo_symbol: 'WSEM.PA', bucket: 'Monde', quote: null, refresh_quote: true, watch: { thesis: 'capex IA', entry_condition: 'sous 11 EUR' } },
    ]);
    // Nothing about holdings, amounts, accounts or the profile, under any key.
    const text = JSON.stringify(brief);
    for (const secret of ['317', '6392', '41.857', '1.0325', '2026-07-01', 'ledger', 'quantite', 'pru', 'invested', 'pnl', 'value', 'detenu', 'pea-main', 'av-insurer', '12345', 'Insurer', 'retraite', 'TMI', 'eleve', 'reference_allocation', 'intro_price', 'review_by']) {
      expect(text, secret).not.toContain(secret);
    }
    // The same portfolio does hold them: the test would notice a field that stopped existing.
    expect(JSON.stringify(portfolio)).toContain('317.123');
  });
});

describe('watch notes', () => {
  it('round-trip through the DB, refuse an unknown ticker, surface as watch_note in portfolio.json', async () => {
    const db = await tmpDb();
    db.upsertInstrument({ ticker: 'WSEM', name: 'piste', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 1 });
    const note = {
      ticker: 'WSEM',
      introduced: '2026-08-07',
      introPrice: 12.3,
      thesis: 't',
      entryCondition: 'c',
      reviewBy: '2026-08-28',
      status: 'watching',
      log: [{ date: '2026-08-07', note: 'n' }],
      confidence: 'medium',
    };
    db.upsertWatchNote(note);
    // Membership lives on the instrument row: a note can't exist without one (FK).
    expect(() => db.upsertWatchNote({ ...note, ticker: 'GONE' })).toThrow(/FOREIGN KEY/);
    expect(db.watchNotes()).toEqual([note]);
    const json = composePortfolioJson(db) as { positions: Array<{ ticker: string; watch_note: unknown }> };
    expect(json.positions.find((p) => p.ticker === 'WSEM')?.watch_note).toEqual({
      introduced: '2026-08-07',
      intro_price: 12.3,
      thesis: 't',
      entry_condition: 'c',
      review_by: '2026-08-28',
      status: 'watching',
      log: [{ date: '2026-08-07', note: 'n' }],
      confidence: 'medium',
    });
  });
});

describe('summaryFromReport', () => {
  it('extracts section 1 up to the next section, blank lines dropped', () => {
    const report = [
      '# Audit portefeuille — 2026-07-16',
      '',
      '## 1. Resume executif',
      '',
      "Prochaine meilleure action : rien a faire aujourd'hui.",
      'Le portefeuille progresse de 0,4 %.',
      '',
      '## 2. Mes positions aujourd’hui',
      'PSP5 …',
    ].join('\n');
    expect(summaryFromReport(report)).toBe(
      "Prochaine meilleure action : rien a faire aujourd'hui.\nLe portefeuille progresse de 0,4 %.",
    );
  });

  it('handles plain numbered headings, accents, and a missing section', () => {
    expect(summaryFromReport('1. Résumé exécutif\nRAS.\n2. Mes positions\nx')).toBe('RAS.');
    expect(summaryFromReport('no sections here')).toBe('');
  });

  it('finds an English report\'s executive summary', () => {
    expect(summaryFromReport('## 1. Executive summary\nHold.\n## 2. Positions\nx')).toBe('Hold.');
  });
});

describe('auditPushBody', () => {
  it('pushes only the summary; a report without one pushes a pointer, never the whole report', () => {
    const note = 'Finance/Investments/2026-07-16_audit.md';
    expect(auditPushBody('RAS.\nLe portefeuille progresse de 0,4 %.', note)).toBe(
      'RAS.\nLe portefeuille progresse de 0,4 %.',
    );
    const fallback = auditPushBody(summaryFromReport('## 2. Mes positions\nPSP5 …'), note);
    expect(fallback).toContain(note);
    expect(fallback).not.toContain('PSP5');
  });
});
