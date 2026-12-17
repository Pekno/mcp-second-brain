import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  auditPushBody,
  investmentAuditJob,
  snapshotsFromData,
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

describe('snapshotsFromData', () => {
  it('keeps sourced ok quotes, drops indisponible/null/absent prices and bad JSON', () => {
    const raw = JSON.stringify({
      quotes: {
        PSP5: { price: 24.13, currency: 'EUR', source: 'https://finance.yahoo.com/quote/PSP5.PA', status: 'ok' },
        PCEU: { price: null, status: 'indisponible' },
        AI: { status: 'ok' }, // no price
      },
    });
    expect(snapshotsFromData(raw, '2026-07-16')).toEqual([
      { date: '2026-07-16', ticker: 'PSP5', price: 24.13, currency: 'EUR', source: 'https://finance.yahoo.com/quote/PSP5.PA' },
    ]);
    expect(snapshotsFromData('{nope', '2026-07-16')).toEqual([]);
    expect(snapshotsFromData('{}', '2026-07-16')).toEqual([]);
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
