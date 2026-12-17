import { describe, it, expect } from 'vitest';
import { RunnerAdapter } from '../src/brain/adapters/runner.js';
import { isExternalAdapter, isSearchable, isTaggable, isWritable } from '../src/brain/adapters/types.js';
import type { FetchLike } from '../src/brain/adapters/obsidian.js';

const PORTFOLIO = {
  positions: [
    {
      ticker: 'PSP5',
      name: 'Amundi PEA S&P 500',
      isin: 'FR0011871128',
      yahoo_symbol: 'PSP5.PA',
      role: 'coeur US',
      bucket: 'US',
      detenu: true,
      quantite: 61,
      pru: 51.984,
      quote: { price: 53.1, currency: 'EUR', as_of: '2026-07-15', source: 'yahoo' },
    },
    {
      ticker: 'AI',
      name: 'Air Liquide',
      isin: '',
      yahoo_symbol: 'AI.PA',
      role: '',
      bucket: 'Europe',
      detenu: false,
      quantite: null,
      pru: null,
      quote: { price: 182, currency: 'EUR', as_of: '2026-07-15', source: 'yahoo' },
    },
  ],
  series: [
    { date: '2026-07-14', total: 3200 },
    { date: '2026-07-15', total: 3239.1 },
  ],
};

interface Rec {
  url: string;
  method: string;
  contentType?: string;
  body?: string;
}

function spy(status = 200, body: unknown = PORTFOLIO): { fetchImpl: FetchLike; calls: Rec[] } {
  const calls: Rec[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      contentType: headers['Content-Type'],
      body: init?.body as string | undefined,
    });
    return new Response(JSON.stringify(body), { status });
  };
  return { fetchImpl, calls };
}

describe('RunnerAdapter', () => {
  it('is gather-only and non-external (same-stack service — high topics may still route it)', () => {
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766' });
    expect(isSearchable(adapter)).toBe(true);
    expect(isExternalAdapter(adapter)).toBe(false);
    expect(isWritable(adapter)).toBe(false);
    expect(isTaggable(adapter)).toBe(false);
  });

  it('maps summary + positions to hits on an empty query', async () => {
    const { fetchImpl, calls } = spy();
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766/', fetchImpl });
    const hits = await adapter.search('', {}, 10);

    expect(calls[0]?.url).toBe('http://runner:8766/portfolio.json');

    // Empty query → summary first, then held lines, then watchlist.
    expect(hits[0]?.title).toBe('Portfolio — total value');
    expect(hits[0]?.excerpt).toContain('3239.10 as of 2026-07-15');
    expect(hits[0]?.excerpt).toContain('1 held / 2 tracked');
    expect(hits[1]?.title).toBe('PSP5 — Amundi PEA S&P 500');
    expect(hits[1]?.excerpt).toContain('held 61');
    expect(hits[1]?.excerpt).toContain('PRU 51.98');
    expect(hits[1]?.excerpt).toContain('value 3239.10');
    expect(hits[1]?.excerpt).toContain('P&L +2.1%');
    expect(hits[1]?.uri).toBe('http://runner:8766/portfolio#PSP5');
    expect(hits[2]?.excerpt).toContain('watchlist (not held)');
    expect(hits[2]?.excerpt).toContain('last 182.00 EUR (2026-07-15)');
  });

  it('ranks a query-matching line above the summary', async () => {
    const { fetchImpl } = spy();
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766', fetchImpl });
    const hits = await adapter.search('air liquide', {}, 10);
    expect(hits[0]?.title).toBe('AI — Air Liquide');
  });

  it('rejects an unknown route key (strict schema, mirrors validateSources)', async () => {
    const { fetchImpl } = spy();
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766', fetchImpl });
    await expect(adapter.search('', { nope: true }, 10)).rejects.toThrow();
  });

  it('respects the limit after ranking', async () => {
    const { fetchImpl } = spy();
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766', fetchImpl });
    const hits = await adapter.search('', {}, 2);
    expect(hits).toHaveLength(2);
    expect(hits[0]?.title).toBe('Portfolio — total value');
  });

  it('healthcheck reports HTTP failure detail', async () => {
    const { fetchImpl } = spy(500, { error: 'boom' });
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766', fetchImpl });
    expect(await adapter.healthcheck()).toEqual({ ok: false, detail: 'HTTP 500' });
  });

  // ── Ledger-write tier ────────────────────────────────────────────────────────
  const TX = { at: '2026-07-16', ticker: 'PSP5', side: 'buy' as const, quantity: 10, unitPrice: 52.3, fees: 0, note: '' };

  it('recordTransaction POSTs the tx as JSON', async () => {
    const { fetchImpl, calls } = spy(200, { ok: true });
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766', fetchImpl });
    await adapter.recordTransaction(TX);
    expect(calls[0]).toMatchObject({
      url: 'http://runner:8766/portfolio/tx',
      method: 'POST',
      contentType: 'application/json',
    });
    expect(JSON.parse(calls[0]!.body!)).toEqual(TX);
  });

  it('editTransaction targets the row id', async () => {
    const { fetchImpl, calls } = spy(200, { ok: true });
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766', fetchImpl });
    await adapter.editTransaction(5, TX);
    expect(calls[0]?.url).toBe('http://runner:8766/portfolio/tx/5');
    expect(calls[0]?.method).toBe('POST');
  });

  it('upsertInstrument POSTs to /portfolio/instrument', async () => {
    const { fetchImpl, calls } = spy(200, { ok: true });
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766', fetchImpl });
    await adapter.upsertInstrument({ ticker: 'AI', name: 'Air Liquide', watch: true });
    expect(calls[0]?.url).toBe('http://runner:8766/portfolio/instrument');
    expect(JSON.parse(calls[0]!.body!)).toMatchObject({ ticker: 'AI', watch: true });
  });

  it("surfaces the runner's validation message on a rejected write", async () => {
    const { fetchImpl } = spy(400, { error: 'Cannot sell 999 PSP5: only 61 held.' });
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766', fetchImpl });
    await expect(adapter.recordTransaction({ ...TX, side: 'sell', quantity: 999 })).rejects.toThrow(
      'only 61 held',
    );
  });

  it('falls back to the bare status when the error body is not JSON', async () => {
    const calls: Rec[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, method: (init?.method ?? 'GET').toUpperCase() });
      return new Response('<html>gateway error</html>', { status: 502 });
    };
    const adapter = new RunnerAdapter({ baseUrl: 'http://runner:8766', fetchImpl });
    await expect(adapter.recordTransaction(TX)).rejects.toThrow('HTTP 502');
  });
});
