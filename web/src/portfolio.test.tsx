import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PortfolioScreen } from './screens/Portfolio';
import { parseNum, plainNum, type PfJson, type PfView } from './portfolio-kit';
import type { Me } from './api';

const me = (o: Partial<Me> = {}): Me => ({ unscoped: true, runner: true, scope: null, ...o });

// Shapes taken from the runner's GET /portfolio.json and /portfolio/view.json.
const pf: PfJson = {
  accounts: [
    { id: 'pea', label: 'PEA Boursorama', kind: 'pea', currency: 'EUR', managed: false, value: 728, invested: 701.88, pnl: 26.12, pnl_pct: 3.72 },
    { id: 'av', label: 'AV Spirit', kind: 'av', currency: 'EUR', managed: true, value: 1050, invested: 1000, pnl: 50, pnl_pct: 5 },
  ],
  positions: [
    { ticker: 'AI', name: 'Air Liquide', isin: '', yahoo_symbol: 'AI.PA', role: 'cœur', bucket: 'Europe', account: 'pea', detenu: true, quantite: 4, pru: 175.47, quote: { price: 182, currency: 'EUR', as_of: '2026-07-16', source: 'yahoo' }, watch_note: null },
    { ticker: 'FCPR', name: 'Private Equity Fund', isin: 'FR0000000001', yahoo_symbol: '', role: '', bucket: '', account: 'av', detenu: true, quantite: 10, pru: 100, quote: { price: 105, currency: 'EUR', as_of: '2026-07-02', source: 'ledger' }, watch_note: null },
    { ticker: 'WSEM', name: 'Piste MSCI EM', isin: '', yahoo_symbol: 'WSEM.PA', role: '', bucket: '', account: '', detenu: false, quantite: null, pru: null, quote: null,
      watch_note: { introduced: '2026-06-01', intro_price: 20, thesis: 'Émergents décotés', entry_condition: 'sous 19 €', review_by: '2026-09-01', status: 'watching', log: [{ date: '2026-06-01', note: 'ajout' }] } },
  ],
  transactions: [
    { id: 1, at: '2026-07-01', ticker: 'AI', side: 'buy', quantity: 4, unitPrice: 175.47, fees: 0, note: 'ouverture' },
    { id: 2, at: '2026-07-02', ticker: 'FCPR', side: 'buy', quantity: 10, unitPrice: 100, fees: 1.5, note: '' },
  ],
};
const view: PfView = {
  instruments: [
    { ticker: 'AI', name: 'Air Liquide', isin: '', yahooSymbol: 'AI.PA', bucket: 'Europe', role: 'cœur', watch: 0, account: 'pea' },
    { ticker: 'FCPR', name: 'Private Equity Fund', isin: 'FR0000000001', yahooSymbol: '', bucket: '', role: '', watch: 0, account: 'av' },
    { ticker: 'WSEM', name: 'Piste MSCI EM', isin: '', yahooSymbol: 'WSEM.PA', bucket: '', role: '', watch: 1, account: '' },
  ],
  series: [
    { id: 'av', label: 'AV Spirit', points: [{ date: '2026-07-15', total: 1000 }, { date: '2026-07-16', total: 1050 }], invested: [{ date: '2026-07-15', total: 1000 }, { date: '2026-07-16', total: 1000 }] },
    { id: 'pea', label: 'PEA Boursorama', points: [{ date: '2026-07-15', total: 720 }, { date: '2026-07-16', total: 728 }], invested: [{ date: '2026-07-15', total: 701.88 }, { date: '2026-07-16', total: 701.88 }] },
  ],
  summary: { date: '2026-07-16', text: 'Rien à signaler.' },
  settings: { profile: { objectif: 'croissance' }, reddit_subs: ['bogleheads'], news_rss: [] },
};

interface Call { path: string; init?: RequestInit }
function stub(handlers: Record<string, () => { status?: number; body: unknown }> = {}) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    calls.push({ path, init });
    const key = path.split('?')[0]!;
    const h = handlers[path] ?? handlers[key];
    if (h) {
      const r = h();
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }
    if (path === '/ui/runner/portfolio.json') return new Response(JSON.stringify(pf));
    if (path === '/ui/runner/portfolio/view.json') return new Response(JSON.stringify(view));
    return new Response(JSON.stringify({ error: 'no' }), { status: 404 });
  });
  return calls;
}
const posts = (calls: Call[]) => calls.filter((c) => c.init?.method === 'POST');
const body = (c: Call) => JSON.parse(String(c.init!.body)) as Record<string, unknown>;
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const box = (name: string) => screen.getByRole('form', { name });

afterEach(() => vi.unstubAllGlobals());

describe('parseNum', () => {
  it('accepts a decimal comma, spaces and a point; refuses text', () => {
    expect(parseNum('12,5')).toBe(12.5);
    expect(parseNum('1 234,56')).toBe(1234.56);
    expect(parseNum('1 234.5')).toBe(1234.5);
    expect(parseNum('3')).toBe(3);
    expect(parseNum('abc')).toBeNull();
    expect(parseNum('')).toBeNull();
    expect(parseNum('1,2,3')).toBeNull();
  });
});

describe('plainNum', () => {
  it('never uses exponent notation and trims zeros', () => {
    expect(plainNum(0.0000001)).toBe('0,0000001');
    expect(plainNum(1e-7)).not.toMatch(/e/i);
    expect(plainNum(100)).toBe('100');
    expect(plainNum(1.5)).toBe('1,5');
    expect(parseNum(plainNum(0.0000001))).toBe(0.0000001);
  });
});

describe('Portfolio screen', () => {
  it('renders accounts, positions (quote source, watch note) and the ledger from the runner JSON', async () => {
    stub();
    render(<PortfolioScreen me={me()} />);
    expect((await screen.findAllByText('PEA Boursorama')).length).toBeGreaterThan(0);
    expect(screen.getByText('PILOTÉ')).toBeTruthy();
    expect(screen.getByText('PISTE')).toBeTruthy();
    expect(screen.getByText('2026-07-02 · dernière opération')).toBeTruthy(); // ledger-priced line is labelled
    expect(screen.getByText('2026-07-16 · yahoo')).toBeTruthy();
    expect(screen.getByText(/Émergents décotés/)).toBeTruthy();
    expect(screen.getByText('Rien à signaler.')).toBeTruthy();
    expect(screen.getAllByText(/\+3,7 %/).length).toBeGreaterThan(0); // fr-FR percent with a comma
    expect(screen.getAllByText(/1\s050,00\s€/).length).toBeGreaterThan(0); // fr-FR money
    expect(screen.getByLabelText('Modifier la transaction 2')).toBeTruthy();
  });

  it('chart: accessible summary and a hover tooltip with each line at the date', async () => {
    stub();
    const { container } = render(<PortfolioScreen me={me()} />);
    const svg = await screen.findByRole('img', { name: /Valeur dans le temps.*AV Spirit.*PEA Boursorama/ });
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerEnter(container.querySelector('rect[data-date="2026-07-16"]')!);
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toMatch(/AV Spirit.*1\s050,00\s€.*\+50,00\s€/);
    expect(tip.textContent).toMatch(/PEA Boursorama.*728,00\s€/);
    fireEvent.pointerLeave(svg);
    expect(screen.queryByRole('tooltip')).toBeNull();
    // keyboard: focus shows the latest date, arrows walk back
    fireEvent.focus(svg);
    expect(screen.getByRole('tooltip').textContent).toContain('16 juil');
    fireEvent.keyDown(svg, { key: 'ArrowLeft' });
    expect(screen.getByRole('tooltip').textContent).toContain('15 juil');
  });

  it('adds a transaction: decimal comma parsed, exact body, X-SB-Action header, refresh', async () => {
    const calls = stub({ '/ui/runner/portfolio/tx': () => ({ body: { ok: true, recorded: 1 } }) });
    render(<PortfolioScreen me={me()} />);
    const f = within(await waitFor(() => box('Transaction')));
    type(f.getByLabelText('Date'), '2026-07-20');
    type(f.getByLabelText('Instrument'), 'AI');
    type(f.getByLabelText('Quantité'), '2,5');
    type(f.getByLabelText('Prix unitaire (€)'), '1 234,5');
    type(f.getByLabelText('Frais (€)'), '0,99');
    type(f.getByLabelText('Note (facultatif)'), 'test');
    fireEvent.click(f.getByText('Ajouter la transaction'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    const p = posts(calls)[0]!;
    expect(p.path).toBe('/ui/runner/portfolio/tx');
    expect((p.init!.headers as Record<string, string>)['X-SB-Action']).toBe('1');
    expect(body(p)).toEqual({ at: '2026-07-20', ticker: 'AI', side: 'buy', quantity: 2.5, unitPrice: 1234.5, fees: 0.99, note: 'test' });
    await waitFor(() => expect(calls.filter((c) => c.path === '/ui/runner/portfolio.json').length).toBeGreaterThan(1));
  });

  it('refuses a bad quantity client-side and shows the runner error on a refused write', async () => {
    const calls = stub({ '/ui/runner/portfolio/tx': () => ({ status: 400, body: { error: 'Cannot sell 99 AI: only 4 held.' } }) });
    render(<PortfolioScreen me={me()} />);
    const f = within(await waitFor(() => box('Transaction')));
    type(f.getByLabelText('Instrument'), 'AI');
    type(f.getByLabelText('Sens'), 'sell');
    type(f.getByLabelText('Prix unitaire (€)'), '10');
    fireEvent.click(f.getByText('Ajouter la transaction'));
    expect((await f.findByRole('alert')).textContent).toMatch(/Quantité invalide/);
    expect(posts(calls)).toHaveLength(0);
    type(f.getByLabelText('Quantité'), '99');
    fireEvent.click(f.getByText('Ajouter la transaction'));
    await waitFor(() => expect(f.getByRole('alert').textContent).toBe('Cannot sell 99 AI: only 4 held.'));
  });

  it('editing a ledger row asks for confirmation first, then posts to /tx/:id', async () => {
    const calls = stub({ '/ui/runner/portfolio/tx/2': () => ({ body: { ok: true } }) });
    render(<PortfolioScreen me={me()} />);
    fireEvent.click(await screen.findByLabelText('Modifier la transaction 2'));
    const f = within(box('Transaction'));
    expect((f.getByLabelText('Quantité') as HTMLInputElement).value).toBe('10');
    expect((f.getByLabelText('Frais (€)') as HTMLInputElement).value).toBe('1,5');
    type(f.getByLabelText('Quantité'), '12');
    fireEvent.click(f.getByText('Enregistrer la modification'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/transaction n° 2/);
    expect(posts(calls)).toHaveLength(0); // nothing sent before the yes
    fireEvent.click(within(dialog).getByText('Annuler'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posts(calls)).toHaveLength(0);
    fireEvent.click(f.getByText('Enregistrer la modification'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByText('Modifier'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.path).toBe('/ui/runner/portfolio/tx/2');
    expect(body(posts(calls)[0]!)).toEqual({ at: '2026-07-02', ticker: 'FCPR', side: 'buy', quantity: 12, unitPrice: 100, fees: 1.5, note: '' });
  });

  it('prefills the unit price from /portfolio/price without clobbering a typed one', async () => {
    const calls = stub({ '/ui/runner/portfolio/price': () => ({ body: { price: 182.5, asOf: '2026-07-16', currency: 'EUR', source: 'yahoo' } }) });
    render(<PortfolioScreen me={me()} />);
    const f = within(await waitFor(() => box('Transaction')));
    type(f.getByLabelText('Date'), '2026-07-16');
    type(f.getByLabelText('Instrument'), 'AI');
    await waitFor(() => expect((f.getByLabelText('Prix unitaire (€)') as HTMLInputElement).value).toBe('182,5'));
    expect(calls.some((c) => c.path === '/ui/runner/portfolio/price?ticker=AI&date=2026-07-16')).toBe(true);
    type(f.getByLabelText('Prix unitaire (€)'), '190');
    type(f.getByLabelText('Instrument'), 'FCPR');
    await waitFor(() => expect(calls.filter((c) => c.path.startsWith('/ui/runner/portfolio/price')).length).toBe(2));
    expect((f.getByLabelText('Prix unitaire (€)') as HTMLInputElement).value).toBe('190');
  });

  it('account form posts {id,label,kind,managed}', async () => {
    const calls = stub({ '/ui/runner/portfolio/account': () => ({ body: { ok: true } }) });
    render(<PortfolioScreen me={me()} />);
    const f = within(await waitFor(() => box('Compte')));
    type(f.getByLabelText('Identifiant'), 'per-x');
    type(f.getByLabelText('Libellé'), 'PER X');
    type(f.getByLabelText('Type'), 'per');
    fireEvent.click(f.getByLabelText(/Gestion pilotée/));
    fireEvent.click(f.getByText('Enregistrer le compte'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.path).toBe('/ui/runner/portfolio/account');
    expect(body(posts(calls)[0]!)).toEqual({ id: 'per-x', label: 'PER X', kind: 'per', currency: 'EUR', managed: true });
  });

  it('editing a USD account keeps its currency and locks the id', async () => {
    const usd = { ...pf, accounts: [{ ...pf.accounts[0]!, id: 'cto-us', label: 'CTO US', currency: 'USD' }] };
    const calls = stub({ '/ui/runner/portfolio.json': () => ({ body: usd }), '/ui/runner/portfolio/account': () => ({ body: { ok: true } }) });
    render(<PortfolioScreen me={me()} />);
    fireEvent.click(await screen.findByLabelText('Modifier le compte CTO US'));
    const f = within(box('Compte'));
    const id = f.getByLabelText('Identifiant') as HTMLInputElement;
    expect(id.readOnly).toBe(true);
    expect((f.getByLabelText('Devise') as HTMLInputElement).value).toBe('USD');
    fireEvent.click(f.getByText('Enregistrer le compte'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(body(posts(calls)[0]!)).toMatchObject({ id: 'cto-us', currency: 'USD' });
  });

  it('the confirm dialog shows fees and side', async () => {
    stub({ '/ui/runner/portfolio/tx/2': () => ({ body: { ok: true } }) });
    render(<PortfolioScreen me={me()} />);
    fireEvent.click(await screen.findByLabelText('Modifier la transaction 2'));
    fireEvent.click(within(box('Transaction')).getByText('Enregistrer la modification'));
    const t = (await screen.findByRole('dialog')).textContent!;
    expect(t).toMatch(/achat de 1\s001,50\s€/); // 10 × 100 + 1,5 fees
    expect(t).toMatch(/1,50\s€ de frais/);
  });

  it('instrument: ISIN lookup fills the listing, then posts the partial-update body', async () => {
    const calls = stub({
      '/ui/runner/portfolio/lookup': () => ({ body: { isin: 'FR0011871128', results: [{ symbol: 'PSP5.PA', name: 'Amundi PEA S&P 500', exchange: 'Paris', type: 'ETF' }] } }),
      '/ui/runner/portfolio/instrument': () => ({ body: { ok: true } }),
    });
    render(<PortfolioScreen me={me()} />);
    const f = within(await waitFor(() => box('Instrument')));
    type(f.getByLabelText('ISIN'), 'fr0011871128');
    fireEvent.click(f.getByText('Chercher'));
    await f.findByText('PSP5.PA · Paris');
    type(f.getByLabelText('Compte'), 'pea');
    type(f.getByLabelText('Groupe (facultatif)'), 'US');
    fireEvent.click(f.getByText('Enregistrer l’instrument'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.path).toBe('/ui/runner/portfolio/instrument');
    // blank text fields are omitted (the runner keeps stored values); account and watch always go.
    expect(body(posts(calls)[0]!)).toEqual({ ticker: 'PSP5', yahooSymbol: 'PSP5.PA', name: 'Amundi PEA S&P 500', isin: 'FR0011871128', bucket: 'US', watch: false, account: 'pea' });
  });

  it('instrument: a lookup failure shows the runner message; a piste sends its watchNote, keeping the log', async () => {
    const calls = stub({
      '/ui/runner/portfolio/lookup': () => ({ status: 404, body: { error: 'No listing found for XX0000000000 (Yahoo and Boursorama).' } }),
      '/ui/runner/portfolio/instrument': () => ({ body: { ok: true } }),
    });
    render(<PortfolioScreen me={me()} />);
    const f = within(await waitFor(() => box('Instrument')));
    type(f.getByLabelText('ISIN'), 'XX0000000000');
    fireEvent.click(f.getByText('Chercher'));
    expect((await f.findByRole('alert')).textContent).toMatch(/No listing found/);
    fireEvent.click(screen.getByLabelText('Modifier l’instrument WSEM'));
    type(f.getByLabelText('Thèse'), 'Nouvelle thèse');
    fireEvent.click(f.getByText('Enregistrer l’instrument'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(body(posts(calls)[0]!)).toEqual({
      ticker: 'WSEM', yahooSymbol: 'WSEM.PA', name: 'Piste MSCI EM', watch: true, account: '',
      watchNote: { introduced: '2026-06-01', introPrice: 20, thesis: 'Nouvelle thèse', entryCondition: 'sous 19 €', reviewBy: '2026-09-01', status: 'watching', log: [{ date: '2026-06-01', note: 'ajout' }] },
    });
  });

  it('settings: invalid JSON is refused locally, valid JSON posts {settings: string}', async () => {
    const calls = stub({ '/ui/runner/portfolio/settings': () => ({ body: { ok: true } }) });
    render(<PortfolioScreen me={me()} />);
    const f = within(await waitFor(() => box('Réglages')));
    const area = f.getByLabelText('Réglages (JSON)') as HTMLTextAreaElement;
    expect(JSON.parse(area.value)).toEqual(view.settings);
    type(area, '{nope');
    fireEvent.click(f.getByText('Enregistrer les réglages'));
    expect((await f.findByRole('alert')).textContent).toMatch(/JSON est invalide/);
    expect(posts(calls)).toHaveLength(0);
    type(area, '{"profile":{},"reddit_subs":[],"news_rss":[]}');
    fireEvent.click(f.getByText('Enregistrer les réglages'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(body(posts(calls)[0]!)).toEqual({ settings: '{"profile":{},"reddit_subs":[],"news_rss":[]}' });
  });

  it('says so when the session has no runner, and fetches nothing', () => {
    const calls = stub();
    render(<PortfolioScreen me={me({ runner: false })} />);
    expect(screen.getByRole('alert').textContent).toMatch(/runner n’est pas disponible/);
    expect(calls).toHaveLength(0);
  });
});
