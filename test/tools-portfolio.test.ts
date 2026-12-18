import { describe, it, expect, beforeEach } from 'vitest';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { RunnerAdapter } from '../src/brain/adapters/runner.js';
import {
  getPortfolioTool,
  recordTransactionTool,
  editTransactionTool,
  upsertInstrumentTool,
  upsertAccountTool,
  lookupInstrumentTool,
} from '../src/mcp/tools/portfolio.js';
import type { ServerContext } from '../src/brain/context.js';
import { loadConfig } from '../src/brain/config.js';
import type { FetchLike } from '../src/brain/adapters/obsidian.js';

interface Rec {
  url: string;
  method: string;
  body?: string;
}

function makeCtx(status = 200, responseBody: unknown = { ok: true }): { ctx: ServerContext; calls: Rec[] } {
  const calls: Rec[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), body: init?.body as string | undefined });
    return new Response(JSON.stringify(responseBody), { status });
  };
  const registry = new AdapterRegistry();
  registry.register(new RunnerAdapter({ baseUrl: 'http://runner:8766', fetchImpl }));
  const store = new TopicStore(':memory:', registry);
  const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
  return { ctx: { config, registry, store, now: () => '2026-07-16T00:00:00.000Z' }, calls };
}

let ctx: ServerContext;
let calls: Rec[];

beforeEach(() => {
  ({ ctx, calls } = makeCtx());
});

const TX_ARGS = { at: '2026-07-16', ticker: 'PSP5', side: 'buy', quantity: 10, unit_price: 52.3 };

describe('get_portfolio', () => {
  it('returns positions, value series, and ledger rows with ids (notes redacted)', async () => {
    ({ ctx, calls } = makeCtx(200, {
      positions: [{ ticker: 'PSP5', name: 'Amundi PEA S&P 500', detenu: true, quantite: 61, pru: 51.984, quote: null }],
      series: [{ date: '2026-07-15', total: 3239.1 }],
      transactions: [
        { id: 5, at: '2026-07-10', ticker: 'PSP5', side: 'buy', quantity: 61, unitPrice: 51.984, fees: 0, note: 'token ghp_0123456789abcdefghijklmnopqrstuvwxyz12' },
      ],
      profile: { objectif: 'long terme' },
    }));
    const res = await getPortfolioTool(ctx).handler({});
    expect(res.isError).toBeFalsy();
    expect(calls[0]).toMatchObject({ url: 'http://runner:8766/portfolio.json', method: 'GET' });
    const body = res.structuredContent as {
      positions: Array<{ ticker: string }>;
      series: Array<{ total: number }>;
      transactions: Array<{ id: number; note: string }>;
    };
    expect(body.positions[0]?.ticker).toBe('PSP5');
    expect(body.series[0]?.total).toBe(3239.1);
    expect(body.transactions[0]?.id).toBe(5); // the id edit_transaction targets
    expect(body.transactions[0]?.note).not.toContain('ghp_'); // invariant #2 on the free-text field
  });
});

describe('record_transaction', () => {
  it('maps snake_case args to the runner TxBody and reports what was recorded', async () => {
    const res = await recordTransactionTool(ctx).handler(TX_ARGS);
    expect(res.isError).toBeFalsy();
    expect(calls[0]).toMatchObject({ url: 'http://runner:8766/portfolio/tx', method: 'POST' });
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      at: '2026-07-16',
      ticker: 'PSP5',
      side: 'buy',
      quantity: 10,
      unitPrice: 52.3,
      fees: 0,
      note: '',
    });
    const recorded = (res.structuredContent as { recorded: { unitPrice: number } }).recorded;
    expect(recorded.unitPrice).toBe(52.3);
  });

  it("returns the runner's validation error as a structured failure", async () => {
    ({ ctx, calls } = makeCtx(400, { error: 'Cannot sell 999 PSP5: only 61 held.' }));
    const res = await recordTransactionTool(ctx).handler({ ...TX_ARGS, side: 'sell', quantity: 999 });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { message: string }).message).toContain('only 61 held');
  });

  it('refuses when the runner adapter is not registered', async () => {
    const registry = new AdapterRegistry();
    const store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
    const bare: ServerContext = { config, registry, store, now: () => '2026-07-16T00:00:00.000Z' };
    const res = await recordTransactionTool(bare).handler(TX_ARGS);
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('adapter_unavailable');
  });
});

describe('edit_transaction', () => {
  it('requires confirm: true and makes no network call without it (invariant #4)', async () => {
    const res = await editTransactionTool(ctx).handler({ id: 5, ...TX_ARGS });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { code: string }).code).toBe('confirmation_required');
    expect(calls).toHaveLength(0);
  });

  it('rewrites the row in place when confirmed', async () => {
    const res = await editTransactionTool(ctx).handler({ id: 5, ...TX_ARGS, note: 'fixed', confirm: true });
    expect(res.isError).toBeFalsy();
    expect(calls[0]?.url).toBe('http://runner:8766/portfolio/tx/5');
    expect(JSON.parse(calls[0]!.body!)).toMatchObject({ ticker: 'PSP5', note: 'fixed' });
    // `internal` not given: not sent, so the runner keeps the row's stored flag.
    expect(JSON.parse(calls[0]!.body!)).not.toHaveProperty('internal');
  });

  it('sends `internal` when given, so a fee or coupon row can be flagged', async () => {
    await editTransactionTool(ctx).handler({ id: 5, ...TX_ARGS, internal: true, confirm: true });
    expect(JSON.parse(calls[0]!.body!)).toMatchObject({ internal: true });
  });
});

describe('upsert_instrument', () => {
  it('registers a watchlist-only instrument', async () => {
    const res = await upsertInstrumentTool(ctx).handler({
      ticker: 'ESE',
      name: 'BNP Easy S&P 500',
      isin: 'FR0011550185',
      yahoo_symbol: 'ESE.PA',
      bucket: 'US',
      watch: true,
    });
    expect(res.isError).toBeFalsy();
    expect(calls[0]?.url).toBe('http://runner:8766/portfolio/instrument');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      ticker: 'ESE',
      name: 'BNP Easy S&P 500',
      isin: 'FR0011550185',
      yahooSymbol: 'ESE.PA',
      bucket: 'US',
      watch: true,
    });
    // role/account absent, not '' — the runner keeps whatever it already had (partial update).
    expect(JSON.parse(calls[0]!.body!)).not.toHaveProperty('role');
  });

  it('files an instrument under an account', async () => {
    await upsertInstrumentTool(ctx).handler({
      ticker: 'AVSPDR',
      name: 'SPDR Bloomberg Euro Aggregate Bond',
      account: 'av-life2',
    });
    expect(JSON.parse(calls[0]!.body!).account).toBe('av-life2');
  });

  it("carries a piste's watch_note through, snake_case mapped to the runner's camelCase", async () => {
    await upsertInstrumentTool(ctx).handler({
      ticker: 'WSEM',
      name: 'Piste',
      watch: true,
      watch_note: {
        introduced: '2026-08-07',
        intro_price: 12.3,
        thesis: 'thematique X',
        entry_condition: 'sous 11 EUR',
        review_by: '2026-08-28',
        status: 'watching',
        log: [{ date: '2026-08-07', note: 'introduite' }],
        confidence: 'high',
      },
    });
    expect(JSON.parse(calls[0]!.body!).watchNote).toEqual({
      introduced: '2026-08-07',
      introPrice: 12.3,
      thesis: 'thematique X',
      entryCondition: 'sous 11 EUR',
      reviewBy: '2026-08-28',
      status: 'watching',
      log: [{ date: '2026-08-07', note: 'introduite' }],
      confidence: 'high',
    });
  });
});

describe('lookup_instrument', () => {
  it('resolves an ISIN to the symbol upsert_instrument needs', async () => {
    ({ ctx, calls } = makeCtx(200, {
      isin: 'FR0000000001',
      results: [{ symbol: '0P0000DEMO.F', name: 'FCPR Oddo BHF Global Private Equity A2', exchange: 'Morningstar (via Boursorama)', type: 'MUTUALFUND' }],
    }));
    const res = await lookupInstrumentTool(ctx).handler({ isin: 'fr0000000001' });
    expect(res.isError).toBeFalsy();
    expect(calls[0]).toMatchObject({ url: 'http://runner:8766/portfolio/lookup?isin=FR0000000001', method: 'GET' });
    const body = res.structuredContent as { results: Array<{ symbol: string }> };
    expect(body.results[0]!.symbol).toBe('0P0000DEMO.F');
  });

  it('reports "no symbol" softly — the line is still registerable, priced off its ledger', async () => {
    ({ ctx, calls } = makeCtx(404, { error: 'No listing found for FR0000000002 (Yahoo and Boursorama).' }));
    const res = await lookupInstrumentTool(ctx).handler({ isin: 'FR0000000002' });
    expect(res.isError).toBeFalsy(); // not a tool failure: an unquotable fund is a legitimate answer
    const body = res.structuredContent as { results: unknown[]; note?: string };
    expect(body.results).toEqual([]);
    expect(body.note).toContain('No listing found');
  });
});

describe('record_transaction (batch)', () => {
  it('posts a whole statement as one array body', async () => {
    const res = await recordTransactionTool(ctx).handler({
      transactions: [
        { at: '2026-01-02', ticker: 'USFUND', side: 'buy', quantity: 5.47209, unit_price: 116.5 },
        { at: '2026-07-02', ticker: 'USFUND', side: 'sell', quantity: 0.38325, unit_price: 124.07 },
      ],
    });
    expect(res.isError).toBeFalsy();
    expect(calls).toHaveLength(1); // one round trip, not one per row
    expect(calls[0]?.url).toBe('http://runner:8766/portfolio/tx');
    const body = JSON.parse(calls[0]!.body!) as { transactions: Array<Record<string, unknown>> };
    expect(body.transactions).toHaveLength(2);
    expect(body.transactions[0]).toMatchObject({ ticker: 'USFUND', unitPrice: 116.5, fees: 0 });
  });

  it('refuses an incomplete single row instead of posting NaNs', async () => {
    const res = await recordTransactionTool(ctx).handler({ ticker: 'USFUND' });
    expect(res.isError).toBeTruthy();
    expect(calls).toHaveLength(0);
  });
});

describe('upsert_account', () => {
  it('creates a managed envelope', async () => {
    const res = await upsertAccountTool(ctx).handler({
      id: 'per-insurer',
      label: 'Insurer Retirement PER',
      kind: 'per',
      managed: true,
    });
    expect(res.isError).toBeFalsy();
    expect(calls[0]?.url).toBe('http://runner:8766/portfolio/account');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      id: 'per-insurer',
      label: 'Insurer Retirement PER',
      kind: 'per',
      currency: 'EUR',
      managed: true,
    });
  });
});
