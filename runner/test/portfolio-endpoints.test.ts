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

/** The dashboard's portfolio endpoints, exercised over real HTTP on an ephemeral port. */
describe('portfolio endpoints', () => {
  let server: Server;
  let base: string;
  let db: RunnerDb;

  beforeAll(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-dash-'));
    const cfg = loadConfig({
      OBSIDIAN_API_URL: 'https://vault.example:27124',
      OBSIDIAN_API_KEY: 'k',
      STATE_DIR: dir,
    } as NodeJS.ProcessEnv);
    db = new RunnerDb(path.join(dir, 'runner.db'));
    // Yahoo search stub: multi-listing ISIN, empty result, and a 403-blocked IP.
    const yahooStub = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('FR0011871128')) {
        return new Response(
          JSON.stringify({
            quotes: [
              { symbol: 'PSP5.DE', longname: 'Amundi PEA S&P 500 (XETRA)', exchDisp: 'XETRA', quoteType: 'ETF' },
              { symbol: 'PSP5.PA', longname: 'Amundi PEA S&P 500 ESG UCITS ETF Acc', exchDisp: 'Paris', quoteType: 'ETF' },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes('XX0000000000')) return new Response(JSON.stringify({ quotes: [] }), { status: 200 });
      // An FCPR: absent from Yahoo's ISIN index, but Boursorama knows its Morningstar id.
      // Markup trimmed from the real https://www.boursorama.com/recherche/ajax response.
      if (u.includes('boursorama.com') && u.includes('FR0000000001')) {
        return new Response(
          `<ul><li><a class="search__list-link" href="/bourse/opcvm/cours/0P0000DEMO/"><div>
             <span class="search__item-title">FCPR Oddo BHF Global Private Equity A2</span>
           </div></a></li></ul>`,
          { status: 200 },
        );
      }
      if (u.includes('/v1/finance/search') && u.includes('FR0000000001')) {
        return new Response(JSON.stringify({ quotes: [] }), { status: 200 });
      }
      if (u.includes('/v8/finance/chart/PSP5.PA')) {
        const ts = (d: string): number => Math.floor(Date.parse(d) / 1000);
        return new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  timestamp: [ts('2026-07-14T16:00:00Z'), ts('2026-07-15T16:00:00Z'), ts('2026-07-17T16:00:00Z')],
                  indicators: { quote: [{ close: [50, 51.5, 99] }] },
                  meta: { currency: 'EUR' },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('blocked', { status: 403 });
    }) as typeof fetch;
    const app = buildDashboard(cfg, new ClaudeAuth(dir), new JobScheduler(db, {}), db, yahooStub);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
  });

  const post = (url: string, body: unknown): Promise<Response> =>
    fetch(`${base}${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('GET / still renders the jobs page after the shared-head refactor', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Jobs');
    expect(html).toContain('PORTFOLIO'); // nav tab to the new page
    expect(html).toContain('--sans:'); // the shared stylesheet made it into <head>
  });

  it('pages load nothing from an outside address, also when proxied under the graph navbar', async () => {
    // A resource fetched on page load tells its host the visitor's IP. Plain <a href> links are fine.
    const outsideLoad =
      /<(?:link|script|img|iframe|source|video|audio)\b[^>]*\b(?:href|src)\s*=\s*["']?(?:https?:)?\/\/|@import|url\(\s*["']?(?:https?:)?\/\//i;
    for (const page of ['/', '/portfolio']) {
      for (const headers of [{}, { 'x-brain-graph-url': '/ui' }] as Record<string, string>[]) {
        const html = await (await fetch(`${base}${page}`, { headers })).text();
        expect(html).not.toMatch(outsideLoad);
      }
    }
  });

  it('GET /portfolio renders the page', async () => {
    const res = await fetch(`${base}/portfolio`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Portfolio value');
    expect(html).toContain('Record a transaction');
  });

  it('GET /portfolio renders chart + P&L once transactions and snapshots exist', async () => {
    db.upsertInstrument({ ticker: 'AI', name: 'Air Liquide', isin: '', yahooSymbol: 'AI.PA', bucket: 'Europe', role: '', watch: 0 });
    db.addTransaction({ at: '2026-07-01', ticker: 'AI', side: 'buy', quantity: 4, unitPrice: 175.47, fees: 0, note: '' });
    db.upsertSnapshot({ date: '2026-07-15', ticker: 'AI', price: 180, currency: 'EUR', source: 's' });
    db.upsertSnapshot({ date: '2026-07-16', ticker: 'AI', price: 182, currency: 'EUR', source: 's' });
    const html = await (await fetch(`${base}/portfolio`)).text();
    expect(html).toContain('<svg'); // ≥2 snapshots → the value chart renders
    expect(html).toContain('Air Liquide');
    expect(html).toContain('182.00'); // latest snapshot price in the positions table
    expect(html).toContain('728.00'); // value = 4 × 182
  });

  it('account upsert, then instruments file under it — an unknown id is refused', async () => {
    expect((await post('/portfolio/account', { id: 'av-life2', label: 'Insurer Life 2', kind: 'av', managed: true })).status).toBe(200);
    expect(db.accounts()[0]).toMatchObject({ id: 'av-life2', label: 'Insurer Life 2', managed: 1 });

    const bad = await post('/portfolio/instrument', { ticker: 'X', name: 'X', account: 'nope' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain('Unknown account');

    expect((await post('/portfolio/instrument', { ticker: 'AVSPDR', name: 'SPDR Euro Agg', account: 'av-life2' })).status).toBe(200);
    expect(db.instruments().find((i) => i.ticker === 'AVSPDR')?.account).toBe('av-life2');
  });

  it('account row carries a ▲ when latent P&L rose between the last two snapshot days', async () => {
    db.upsertAccount({ id: 'av-life2', label: 'Insurer Life 2', kind: 'av', currency: 'EUR', managed: 1 });
    db.upsertInstrument({ ticker: 'AVSPDR', name: 'SPDR Euro Agg', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 0, account: 'av-life2' });
    db.addTransaction({ at: '2026-07-02', ticker: 'AVSPDR', side: 'buy', quantity: 10, unitPrice: 100, fees: 0, note: '' });
    db.upsertSnapshot({ date: '2026-07-15', ticker: 'AVSPDR', price: 100, currency: 'EUR', source: 's' });
    db.upsertSnapshot({ date: '2026-07-16', ticker: 'AVSPDR', price: 105, currency: 'EUR', source: 's' });
    const html = await (await fetch(`${base}/portfolio`)).text();
    expect(html).toContain('▲'); // latent went 0 → +50 on the account's series
    expect(html).toContain('latent +'); // the arrow's title spells out the delta
  });

  it('loads a whole statement in one call, and rolls the lot back on a bad row', async () => {
    db.upsertInstrument({ ticker: 'ARD', name: 'Private Equity Fund', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 0 });
    const before = db.transactions().length; // the suite shares one db (beforeAll)
    const ok = await post('/portfolio/tx', {
      transactions: [
        { at: '2026-01-02', ticker: 'ARD', side: 'buy', quantity: 1.1085, unitPrice: 115.02 },
        { at: '2026-06-19', ticker: 'ARD', side: 'sell', quantity: 0.01068, unitPrice: 116.21 },
        { at: '2026-07-03', ticker: 'ARD', side: 'buy', quantity: 0.25455, unitPrice: 116.21 },
      ],
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ recorded: 3 });
    expect(db.transactions()).toHaveLength(before + 3);

    // A sell only the batch's own earlier rows could cover proves rows are checked in ledger order.
    const partial = await post('/portfolio/tx', {
      transactions: [
        { at: '2026-07-10', ticker: 'ARD', side: 'buy', quantity: 1, unitPrice: 116 },
        { at: '2026-07-11', ticker: 'ARD', side: 'sell', quantity: 99, unitPrice: 116 },
      ],
    });
    expect(partial.status).toBe(400);
    expect(((await partial.json()) as { error: string }).error).toContain('row 2');
    expect(db.transactions()).toHaveLength(before + 3); // the good first row rolled back with the bad one
  });

  it('filing an existing line under an account keeps every field it did not resend', async () => {
    await post('/portfolio/account', { id: 'pea-old', label: 'PEA', kind: 'pea' });
    await post('/portfolio/instrument', {
      ticker: 'LEGACY', name: 'Amundi PEA S&P 500', isin: 'FR0011871128', yahooSymbol: 'PSP5.PA', bucket: 'US', role: 'coeur',
    });

    // The reassignment an existing portfolio needs after accounts appear: ticker + account, nothing else.
    expect((await post('/portfolio/instrument', { ticker: 'LEGACY', account: 'pea-old' })).status).toBe(200);
    expect(db.instruments().find((i) => i.ticker === 'LEGACY')).toMatchObject({
      account: 'pea-old',
      name: 'Amundi PEA S&P 500',
      isin: 'FR0011871128',
      yahooSymbol: 'PSP5.PA', // ← would be '' under replace semantics, silently unpricing the line
      bucket: 'US',
      role: 'coeur',
    });

    // A brand-new instrument still has to say what it is.
    const nameless = await post('/portfolio/instrument', { ticker: 'GHOST', account: 'pea-old' });
    expect(nameless.status).toBe(400);
    expect(((await nameless.json()) as { error: string }).error).toContain('needs a name');
  });

  it('registers a piste with its watch_note in one call, and replaces the note on update', async () => {
    const note = {
      introduced: '2026-08-07', introPrice: 12.3, thesis: 'thematique X',
      entryCondition: 'sous 11 EUR', reviewBy: '2026-08-28', status: 'watching',
      log: [{ date: '2026-08-07', note: 'introduite' }],
    };
    expect((await post('/portfolio/instrument', { ticker: 'WSEM', name: 'Piste', watch: true, watchNote: note })).status).toBe(200);
    expect(db.watchNotes()).toEqual([{ ...note, ticker: 'WSEM' }]);

    // Replace semantics: the caller resends the whole note, log included.
    const updated = { ...note, status: 'dropped', log: [...note.log, { date: '2026-08-20', note: 'these invalidee' }] };
    await post('/portfolio/instrument', { ticker: 'WSEM', watchNote: updated });
    expect(db.watchNotes()[0]).toMatchObject({ status: 'dropped', log: updated.log });

    // Instrument fields the note-only call omitted are untouched (partial merge still applies).
    expect(db.instruments().find((i) => i.ticker === 'WSEM')).toMatchObject({ name: 'Piste', watch: 1 });
  });

  it('the transaction picker separates the same fund held in two envelopes', async () => {
    await post('/portfolio/account', { id: 'pea-b', label: 'PEA Boursorama', kind: 'pea' });
    await post('/portfolio/account', { id: 'av-b', label: 'AV Spirit 2', kind: 'av' });
    const line = { name: 'Amundi PEA S&P 500', isin: 'FR0011871128', yahooSymbol: 'PSP5.PA' };
    await post('/portfolio/instrument', { ...line, ticker: 'PEA:PSP5', account: 'pea-b' });
    await post('/portfolio/instrument', { ...line, ticker: 'AV:PSP5', account: 'av-b' });

    const html = await (await fetch(`${base}/portfolio`)).text();
    const select = /<select id="tx-ticker"[^>]*>([\s\S]*?)<\/select>/.exec(html)?.[1] ?? '';
    expect(select).toContain('<optgroup label="PEA Boursorama"><option value="PEA:PSP5">');
    expect(select).toContain('<optgroup label="AV Spirit 2"><option value="AV:PSP5">');
    // Lines with no envelope are visibly parked rather than silently mixed in.
    expect(select).toContain('<optgroup label="No account">');
  });

  it('instrument upsert + buy happy path', async () => {
    const instr = await post('/portfolio/instrument', {
      ticker: 'psp5', // normalized to upper-case
      name: 'Amundi PEA S&P 500',
      isin: 'FR0011871128',
      yahooSymbol: 'PSP5.PA',
      bucket: 'US',
      role: 'coeur US',
      watch: false,
    });
    expect(instr.status).toBe(200);
    expect(db.instruments().some((i) => i.ticker === 'PSP5')).toBe(true);

    const buy = await post('/portfolio/tx', {
      at: '2026-07-16',
      ticker: 'PSP5',
      side: 'buy',
      quantity: 61,
      unitPrice: 51.984,
    });
    expect(buy.status).toBe(200);
    expect(db.transactions().filter((t) => t.ticker === 'PSP5')).toHaveLength(1);
  });

  it('rejects unknown instruments, oversells and malformed bodies', async () => {
    const unknown = await post('/portfolio/tx', { at: '2026-07-16', ticker: 'NOPE', side: 'buy', quantity: 1, unitPrice: 1 });
    expect(unknown.status).toBe(400);

    const oversell = await post('/portfolio/tx', { at: '2026-07-16', ticker: 'PSP5', side: 'sell', quantity: 999, unitPrice: 60 });
    expect(oversell.status).toBe(400);
    expect(((await oversell.json()) as { error: string }).error).toContain('only 61 held');

    const badDate = await post('/portfolio/tx', { at: '16/07/2026', ticker: 'PSP5', side: 'buy', quantity: 1, unitPrice: 1 });
    expect(badDate.status).toBe(400);
  });

  it('edits a transaction in place; sell check excludes the edited tx itself', async () => {
    const tx = db.transactions().find((t) => t.ticker === 'PSP5')!;
    // Turn the 61-share buy into a 61-share sell: held-check must not count the old buy.
    const flip = await post(`/portfolio/tx/${tx.id}`, { at: tx.at, ticker: 'PSP5', side: 'sell', quantity: 61, unitPrice: 60 });
    expect(flip.status).toBe(400); // nothing else held → oversell

    const countBefore = db.transactions().length;
    const edit = await post(`/portfolio/tx/${tx.id}`, { at: '2026-07-10', ticker: 'PSP5', side: 'buy', quantity: 50, unitPrice: 52, note: 'fixed' });
    expect(edit.status).toBe(200);
    const after = db.transactions().find((t) => t.id === tx.id)!;
    expect(after).toMatchObject({ at: '2026-07-10', quantity: 50, unitPrice: 52, note: 'fixed' });
    expect(db.transactions()).toHaveLength(countBefore); // updated, not duplicated

    expect((await post('/portfolio/tx/9999', { at: '2026-07-10', ticker: 'PSP5', side: 'buy', quantity: 1, unitPrice: 1 })).status).toBe(404);
    // Restore the ledger the later tests (price lookup) assume.
    const back = await post(`/portfolio/tx/${tx.id}`, { at: tx.at, ticker: 'PSP5', side: 'buy', quantity: 61, unitPrice: 51.984 });
    expect(back.status).toBe(200);
  });

  it('price lookup: last close at/before the date; snapshot fallback when Yahoo is blocked', async () => {
    // PSP5 chart has closes on 07-14 (50), 07-15 (51.5), 07-17 (99): a 07-16 tx gets 07-15's close.
    const yahoo = await fetch(`${base}/portfolio/price?ticker=PSP5&date=2026-07-16`);
    expect(yahoo.status).toBe(200);
    expect(await yahoo.json()).toMatchObject({ price: 51.5, asOf: '2026-07-15', source: 'yahoo' });

    // AI's chart URL is 403-blocked by the stub → falls back to the audit snapshot (182 on 07-16).
    const snap = await fetch(`${base}/portfolio/price?ticker=AI&date=2026-07-20`);
    expect(snap.status).toBe(200);
    expect(await snap.json()).toMatchObject({ price: 182, asOf: '2026-07-16', source: 'snapshot' });

    expect((await fetch(`${base}/portfolio/price?ticker=NOPE&date=2026-07-16`)).status).toBe(404);
    expect((await fetch(`${base}/portfolio/price?ticker=PSP5&date=16/07/2026`)).status).toBe(400);
    // Blocked AND no snapshot at/before the date → 502.
    expect((await fetch(`${base}/portfolio/price?ticker=AI&date=2026-07-01`)).status).toBe(502);
  });

  it('ISIN lookup: Paris listing first, invalid/unknown/blocked handled', async () => {
    const ok = await fetch(`${base}/portfolio/lookup?isin=fr0011871128`);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { isin: string; results: Array<{ symbol: string; name: string }> };
    expect(body.isin).toBe('FR0011871128');
    expect(body.results[0]!.symbol).toBe('PSP5.PA'); // .PA sorted ahead of XETRA
    expect(body.results[0]!.name).toContain('Amundi');

    expect((await fetch(`${base}/portfolio/lookup?isin=nope`)).status).toBe(400);
    expect((await fetch(`${base}/portfolio/lookup?isin=XX0000000000`)).status).toBe(404);

    const blocked = await fetch(`${base}/portfolio/lookup?isin=IE000I8KRLL9`);
    expect(blocked.status).toBe(502);
    expect(((await blocked.json()) as { error: string }).error).toContain('manually');
  });

  it('falls back to Boursorama for a fund Yahoo cannot resolve by ISIN', async () => {
    const res = await fetch(`${base}/portfolio/lookup?isin=FR0000000001`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Array<{ symbol: string; name: string; exchange: string }> };
    // The Morningstar id + `.F` IS the Yahoo symbol the quote poller then uses daily.
    expect(body.results[0]).toMatchObject({
      symbol: '0P0000DEMO.F',
      name: 'FCPR Oddo BHF Global Private Equity A2',
    });
    expect(body.results[0]!.exchange).toContain('Boursorama');
  });

  it('settings round-trip with validation', async () => {
    const bad = await post('/portfolio/settings', { settings: '{nope' });
    expect(bad.status).toBe(400);

    const ok = await post('/portfolio/settings', {
      settings: JSON.stringify({ profile: { objectif: 'long terme' }, reddit_subs: ['vosfinances'], news_rss: [] }),
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(db.getSetting('profile')!)).toEqual({ objectif: 'long terme' });
  });

  it('GET /portfolio.json serves the machine-readable portfolio for the brain-mcp runner adapter', async () => {
    const res = await fetch(`${base}/portfolio.json`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      positions: Array<{ ticker: string; detenu: boolean; quantite: number | null; quote: { price: number } | null }>;
      series: Array<{ date: string; total: number }>;
      transactions: Array<{ id: number; ticker: string; side: string }>;
    };
    const ai = json.positions.find((p) => p.ticker === 'AI')!;
    expect(ai.detenu).toBe(true);
    expect(ai.quantite).toBe(4);
    expect(ai.quote?.price).toBe(182);
    // Last point: AI at its snapshot (4 × 182) plus every other line carried at its last known
    // price — including ones Yahoo never quoted, priced off their own ledger rows.
    expect(json.series.at(-1)!.date).toBe('2026-07-16');
    expect(json.series.at(-1)!.total).toBeGreaterThan(728);
    // Ledger rows ride along with their ids — edit_transaction needs them.
    const tx = json.transactions.find((t) => t.ticker === 'PSP5')!;
    expect(tx.id).toBeGreaterThan(0);
    expect(tx.side).toBe('buy');
  });
});

/** The value chart, on its own database: one line per envelope, colours pinned to the account. */
describe('portfolio chart', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-chart-'));
    const cfg = loadConfig({
      OBSIDIAN_API_URL: 'https://vault.example:27124',
      OBSIDIAN_API_KEY: 'k',
      STATE_DIR: dir,
    } as NodeJS.ProcessEnv);
    const db = new RunnerDb(path.join(dir, 'runner.db'));
    // Ids deliberately out of display order: 'a-av' sorts first, so it takes slot 1 even though
    // the PER is the bigger and first-listed envelope — hue follows identity, never rank.
    db.upsertAccount({ id: 'z-per', label: 'PER', kind: 'per', currency: 'EUR', managed: 1 });
    db.upsertAccount({ id: 'a-av', label: 'AV', kind: 'av', currency: 'EUR', managed: 1 });
    db.upsertInstrument({ ticker: 'FUND1', name: 'Fund one', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 0, account: 'z-per' });
    db.upsertInstrument({ ticker: 'FUND2', name: 'Fund two', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 0, account: 'a-av' });
    db.addTransaction({ at: '2026-07-01', ticker: 'FUND1', side: 'buy', quantity: 10, unitPrice: 100, fees: 0, note: '' });
    db.addTransaction({ at: '2026-07-01', ticker: 'FUND2', side: 'buy', quantity: 2, unitPrice: 50, fees: 0, note: '' });
    for (const [date, p1, p2] of [['2026-07-15', 101, 51], ['2026-07-16', 103, 49]] as const) {
      db.upsertSnapshot({ date, ticker: 'FUND1', price: p1, currency: 'EUR', source: 's' });
      db.upsertSnapshot({ date, ticker: 'FUND2', price: p2, currency: 'EUR', source: 's' });
    }
    server = buildDashboard(cfg, new ClaudeAuth(dir), new JobScheduler(db, {}), db).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => server.close());

  it('draws one line per account with a labelled legend, not one summed curve', async () => {
    const html = await (await fetch(`${base}/portfolio`)).text();
    const svg = /<svg[\s\S]*?<\/svg>/.exec(html)?.[0] ?? '';
    // Two accounts → two solid value lines, each shadowed by its dashed invested baseline.
    expect(svg.match(/<polyline/g)).toHaveLength(4);
    expect(svg.match(/stroke-dasharray="4 4"/g)).toHaveLength(2);
    expect(svg).toContain('stroke="var(--s1)"');
    expect(svg).toContain('stroke="var(--s2)"');
    expect(svg).toContain('<g id="xh"'); // crosshair hairline the hover tooltip script drives
    expect(svg).toContain('&#34;2026-07-16&#34;:98'); // AV's per-date value rides in the data-c payload
    // Identity is never colour-alone: the legend names each series and shows its latest value.
    expect(html).toContain('1,030.00'); // PER: 10 × 103 (eur() groups en-US)
    expect(html).toContain('98.00'); // AV: 2 × 49
    expect(html).not.toContain('All accounts'); // the old filter row is gone
  });
});
