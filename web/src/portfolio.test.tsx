import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PortfolioScreen } from './screens/Portfolio';
import { CountUp } from './motion-kit';
import { Bar } from './portfolio/ui';
import {
  clipSeries, niceTicks, pct, share, signedEur, signedEur0, parseNum, periodChange, plainNum, portfolioTotals, quoteState, rangeStart, totalSeries,
  type PfJson, type PfSeries, type PfView,
} from './portfolio-kit';
import type { Me } from './api';

const me = (o: Partial<Me> = {}): Me => ({ unscoped: true, runner: true, scope: null, ...o });

// Shapes taken from the runner's GET /portfolio.json and /portfolio/view.json.
const pf: PfJson = {
  accounts: [
    { id: 'pea', label: 'PEA principal', kind: 'pea', currency: 'EUR', managed: false, value: 728, invested: 701.88, pnl: 26.12, pnl_pct: 3.72 },
    { id: 'av', label: 'Assurance vie', kind: 'av', currency: 'EUR', managed: true, value: 1050, invested: 1000, pnl: 50, pnl_pct: 5 },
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
    { id: 'av', label: 'Assurance vie', points: [{ date: '2026-07-15', total: 1000 }, { date: '2026-07-16', total: 1050 }], invested: [{ date: '2026-07-15', total: 1000 }, { date: '2026-07-16', total: 1000 }] },
    { id: 'pea', label: 'PEA principal', points: [{ date: '2026-07-15', total: 720 }, { date: '2026-07-16', total: 728 }], invested: [{ date: '2026-07-15', total: 701.88 }, { date: '2026-07-16', total: 701.88 }] },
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

const NOW = '2026-07-17';
const renderScreen = () => render(<PortfolioScreen me={me()} day={NOW} />);
/** Opens an entry dialog from the action row and returns its form. */
const openForm = async (button: string, form: string) => {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^Ajouter .*${button}`, 'i') }));
  return within(await waitFor(() => box(form)));
};
const withPf = (o: Partial<PfJson>) => ({ '/ui/runner/portfolio.json': () => ({ body: { ...pf, ...o } }) });
const withView = (o: Partial<PfView>) => ({ '/ui/runner/portfolio/view.json': () => ({ body: { ...view, ...o } }) });
const confirmDialog = () => screen.findByRole('dialog', { name: /Modifier la transaction n° 2/ });

afterEach(() => vi.unstubAllGlobals());

describe('parseNum', () => {
  it('accepts a decimal comma, spaces and a point; refuses text', () => {
    expect(parseNum('12,5')).toBe(12.5);
    expect(parseNum('1 234,56')).toBe(1234.56);
    expect(parseNum('1 234.5')).toBe(1234.5);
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

describe('portfolioTotals', () => {
  it('with accounts: the runner’s own account figures, gain = value − invested', () => {
    const t = portfolioTotals(pf, view.series, NOW);
    expect(t.value).toBeCloseTo(1778);
    expect(t.invested).toBeCloseTo(1701.88);
    expect(t.gain).toBeCloseTo(76.12);
    expect(t.gainPct).toBeCloseTo(4.4727, 3);
    expect(t.asOf).toBe('2026-07-16');
    expect(t.degraded).toBe(1); // FCPR is priced from the ledger
    expect(t.loose).toBeNull();
  });

  it('reports held lines outside every account instead of adding them; no % when nothing is invested', () => {
    const stray = { ...pf.positions[0]!, ticker: 'ZZ', account: '' };
    const t = portfolioTotals({ ...pf, positions: [...pf.positions, stray] }, view.series, NOW);
    expect(t.value).toBeCloseTo(1778);
    expect(t.loose).toEqual({ lines: 1, value: 4 * 182 });
    const zero = { ...pf, accounts: pf.accounts.map((a) => ({ ...a, invested: 0 })) };
    expect(portfolioTotals(zero, [], NOW).gainPct).toBeNull();
  });

  it('without accounts: quantity × price over priced held lines, invested from the series’ last point', () => {
    const inv = [{ date: 'a', total: 1 }, { date: 'b', total: 1000 }];
    const t = portfolioTotals({ accounts: [], positions: pf.positions }, [{ id: '', label: 'Total', points: [], invested: inv }], NOW);
    expect(t.value).toBeCloseTo(4 * 182 + 10 * 105);
    expect(t.invested).toBe(1000);
    expect(t.gain).toBeCloseTo(778);
    expect(portfolioTotals({ accounts: [], positions: pf.positions }, [], NOW).invested).toBeNull();
  });
});

describe('chart helpers', () => {
  const pt = (date: string, total: number) => ({ date, total });
  it('totalSeries carries each account forward from its last point and counts 0 before its first', () => {
    const a: PfSeries = { id: 'a', label: 'A', points: [pt('2026-01-01', 100), pt('2026-01-03', 120)], invested: [pt('2026-01-01', 90), pt('2026-01-03', 90)] };
    const b: PfSeries = { id: 'b', label: 'B', points: [pt('2026-01-02', 50)], invested: [pt('2026-01-02', 40)] };
    const t = totalSeries([a, b]);
    expect(t.points).toEqual([pt('2026-01-01', 100), pt('2026-01-02', 150), pt('2026-01-03', 170)]);
    expect(t.invested).toEqual([pt('2026-01-01', 90), pt('2026-01-02', 130), pt('2026-01-03', 130)]);
  });
  it('"Cours au" ignores ledger-priced lines', () => {
    const only = pf.positions.map((p) => (p.ticker === 'AI' ? { ...p, quote: { ...p.quote!, source: 'ledger', as_of: '2026-07-16' } } : p));
    expect(portfolioTotals({ ...pf, positions: only }, [], NOW).asOf).toBeNull();
    expect(portfolioTotals(pf, [], NOW).asOf).toBe('2026-07-16');
  });
  it('niceTicks gives 1/2/5 × 10ⁿ steps', () => {
    expect(niceTicks(0, 100)).toEqual([0, 50, 100]);
    expect(niceTicks(1020, 1980)).toEqual([1200, 1400, 1600, 1800]);
    expect(niceTicks(5, 5)).toEqual([5]);
  });
  it('rangeStart, clipSeries and periodChange', () => {
    expect(rangeStart('3M', '2026-07-16')).toBe('2026-04-16');
    expect(rangeStart('Max', '2026-07-16')).toBe('');
    expect(rangeStart('1M', '2026-03-31')).toBe('2026-02-28');
    expect(rangeStart('1A', '2028-02-29')).toBe('2027-02-28');
    expect(rangeStart('3M', '2026-01-31')).toBe('2025-10-31');
    const s: PfSeries = { id: 'a', label: 'A', points: [pt('2026-06-01', 100), pt('2026-07-01', 150)], invested: [pt('2026-06-01', 100), pt('2026-07-01', 120)] };
    expect(clipSeries(s, '2026-06-15').points).toHaveLength(1);
    expect(periodChange(s)).toEqual({ from: '2026-06-01', to: '2026-07-01', dValue: 50, dDeposits: 20, dGain: 30 });
    expect(periodChange(clipSeries(s, '2026-06-15'))).toBeNull();
  });
  it('quoteState flags old, ledger-based and missing prices', () => {
    const q = (as_of: string, source = 'yahoo') => ({ price: 1, currency: 'EUR', as_of, source });
    expect(quoteState(q('2026-07-12'), NOW)).toBe('fresh'); // 5 days: still fine
    expect(quoteState(q('2026-07-11'), NOW)).toBe('stale');
    expect(quoteState(q('2026-07-16', 'ledger'), NOW)).toBe('ledger');
    expect(quoteState(null, NOW)).toBe('none');
  });
});

describe('Portfolio screen', () => {
  it('renders the headline figures, account cards, positions, pistes and the audit from the runner JSON', async () => {
    stub();
    renderScreen();
    expect((await screen.findAllByText('PEA principal')).length).toBeGreaterThan(0);
    expect(screen.getByText('Valeur totale').parentElement!.textContent).toMatch(/1\s778\s€/);
    expect(screen.getByText('Versé net', { selector: 'p' }).parentElement!.textContent).toMatch(/1\s702\s€/);
    const gain = screen.getByText('Plus-value latente').parentElement!;
    expect(gain.textContent).toMatch(/\+76\s€/);
    expect(gain.textContent).toMatch(/\+4,5\s%/); // sign and percent in words
    expect(screen.getByText('Gestion pilotée')).toBeTruthy();
    expect(screen.getByText('dernière opération')).toBeTruthy(); // ledger-priced line is labelled
    expect(screen.getByText(/Émergents décotés/)).toBeTruthy();
    expect(screen.getByText('Rien à signaler.')).toBeTruthy();
    expect(screen.getAllByText(/\+3,7\s%/).length).toBeGreaterThan(0); // fr-FR percent with a comma
    expect(screen.getAllByText(/1\s050,00\s€/).length).toBeGreaterThan(0); // fr-FR money
    expect(screen.getByLabelText('Modifier la transaction 2')).toBeTruthy();
  });

  it('chart: one total line against net invested by default; the tooltip gives value, invested and gain', async () => {
    stub();
    const { container } = renderScreen();
    const svg = await screen.findByRole('img', { name: /Valeur totale et versé net dans le temps/ });
    expect(container.querySelectorAll('svg[role="img"] polyline')).toHaveLength(2);
    fireEvent.pointerEnter(container.querySelector('rect[data-date="2026-07-16"]')!);
    const tip = screen.getByRole('tooltip').textContent!;
    expect(tip).toMatch(/Valeur\s*1\s778,00\s€/);
    expect(tip).toMatch(/Versé net\s*1\s701,88\s€/);
    expect(tip).toMatch(/Gain\s*\+76,12\s€/);
    fireEvent.pointerLeave(svg);
  });

  it('chart "Par compte": accessible summary and a hover tooltip with each line at the date', async () => {
    stub();
    const { container } = renderScreen();
    const toggle = await screen.findByRole('button', { name: 'Par compte' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    const svg = await screen.findByRole('img', { name: /Valeur dans le temps.*Assurance vie.*PEA principal/ });
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerEnter(container.querySelector('rect[data-date="2026-07-16"]')!);
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toMatch(/Assurance vie.*1\s050,00\s€.*\+50,00\s€/);
    expect(tip.textContent).toMatch(/PEA principal.*728,00\s€/);
    fireEvent.pointerLeave(svg);
    expect(screen.queryByRole('tooltip')).toBeNull();
    // keyboard: focus shows the latest date, arrows walk back
    fireEvent.focus(svg);
    expect(screen.getByRole('tooltip').textContent).toContain('16 juil');
    fireEvent.keyDown(svg, { key: 'ArrowLeft' });
    expect(screen.getByRole('tooltip').textContent).toContain('15 juil');
  });

  it('a range chip changes the span the chart reports and the period summary', async () => {
    const pt = (date: string, total: number) => ({ date, total });
    const long: PfSeries = {
      id: 'pea', label: 'PEA principal',
      points: [pt('2026-04-16', 100), pt('2026-06-10', 120), pt('2026-06-16', 130), pt('2026-07-16', 150)],
      invested: [pt('2026-04-16', 100), pt('2026-06-10', 100), pt('2026-06-16', 110), pt('2026-07-16', 110)],
    };
    stub(withView({ series: [long] }));
    renderScreen();
    await screen.findByRole('img', { name: /du 16 avr\. 2026 au 16 juil\. 2026/ });
    expect(screen.getByTestId('period-change').textContent).toMatch(/\+50,00\s€.*\+10,00\s€.*\+40,00\s€/);
    const chips = screen.getByRole('group', { name: 'Période' });
    expect(within(chips).getByRole('button', { name: 'Max' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(chips).getByRole('button', { name: '1M' }));
    await screen.findByRole('img', { name: /du 16 juin 2026 au 16 juil\. 2026/ });
    expect(within(chips).getByRole('button', { name: '1M' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('period-change').textContent).toMatch(/\+20,00\s€.*[^+]0,00\s€.*\+20,00\s€/);
  });

  it('keeps the "not enough history" message', async () => {
    stub(withView({ series: [] }));
    renderScreen();
    expect(await screen.findByText(/Pas encore assez d’historique/)).toBeTruthy();
  });

  it('groups held lines under their account (by value), then "Sans compte", with subtotals', async () => {
    const stray = { ...pf.positions[0]!, ticker: 'ZZ', name: 'Hors compte', account: '' };
    stub(withPf({ positions: [...pf.positions, stray] }));
    const { container } = renderScreen();
    await screen.findByText('Hors compte');
    const heads = [...container.querySelectorAll('th[scope="colgroup"]')].map((h) => h.parentElement!.textContent!);
    expect(heads).toHaveLength(3);
    expect(heads[0]).toMatch(/Assurance vie.*1 ligne.*1\s050,00\s€/);
    expect(heads[1]).toMatch(/PEA principal.*1 ligne/);
    expect(heads[2]).toMatch(/Sans compte/);
  });

  it('position weights add up to 100 % over the lines shown, including lines outside every account', async () => {
    const stray = { ...pf.positions[0]!, ticker: 'ZZ', name: 'Hors compte', account: '' };
    stub(withPf({ positions: [...pf.positions, stray] }));
    const { container } = renderScreen();
    await screen.findByText('Hors compte');
    // Line weights, then the section headers' shares: each set covers the whole portfolio.
    for (const rows of ['tbody tr:not(.bg-surface-2)', 'tbody tr.bg-surface-2']) {
      const w = [...container.querySelectorAll(`${rows} td:nth-child(2) .text-right`)].map((e) => parseFloat(e.textContent!.replace(',', '.')));
      expect(w).toHaveLength(3);
      expect(w.reduce((a, b) => a + b, 0)).toBeGreaterThan(99.5);
      expect(w.reduce((a, b) => a + b, 0)).toBeLessThan(100.5);
    }
  });

  it('share keeps one decimal; a value that rounds to zero prints without a sign', () => {
    expect(share(3)).toMatch(/^3,0\s%$/);
    expect(share(100)).toMatch(/^100,0\s%$/);
    expect(signedEur0(-0.3)).toMatch(/^0\s€$/);
    expect(signedEur(-0.001)).toMatch(/^0,00\s€$/);
    expect(pct(-0.04)).toMatch(/^0\s%$/);
    expect(pct(2.5)).toMatch(/^\+2,5\s%$/);
    expect(signedEur0(-12)).toMatch(/^-12\s€$/);
  });

  it('an account header shows the runner’s account value, not the sum of its lines', async () => {
    stub(withPf({ accounts: pf.accounts.map((a) => (a.id === 'pea' ? { ...a, value: 1000 } : a)) }));
    const { container } = renderScreen();
    await screen.findByText('Air Liquide');
    const pea = [...container.querySelectorAll('th[scope="colgroup"]')].find((h) => /PEA/.test(h.textContent!))!;
    expect(pea.parentElement!.textContent).toMatch(/1\s000,00\s€/); // lines are worth 728 €
    expect(pea.parentElement!.textContent).not.toMatch(/728,00/);
    expect(pea.parentElement!.textContent).toMatch(/40,9\s%/); // the share is its lines' weight (728 of 1778), like the bars below it
  });

  it('CountUp under reduced motion renders the formatted final value', () => {
    const { container } = render(<CountUp value={1234.5} format={(n) => `${n.toFixed(1)} €`} />);
    expect(container.textContent).toBe('1234.5 €');
  });

  it('the three action buttons keep an accessible name with their word and open their dialog', async () => {
    stub();
    renderScreen();
    for (const [name, dialog] of [[/transaction/i, 'Transaction'], [/instrument/i, 'Instrument'], [/compte/i, 'Compte']] as const) {
      const group = within(await screen.findByRole('group', { name: 'Saisie' }));
      fireEvent.click(group.getByRole('button', { name }));
      expect(screen.getByRole('dialog', { name: dialog })).toBeTruthy();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  });

  it('every details block has a summary with its label and a decorative chevron, and holds its content', async () => {
    stub();
    const { container } = renderScreen();
    await screen.findByText('Journal (1)');
    const blocks = [...container.querySelectorAll('details')];
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const d of blocks) {
      const sum = d.querySelector(':scope > summary')!;
      expect(sum.textContent!.trim().length).toBeGreaterThan(0);
      expect(sum.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
      expect(d.children.length).toBeGreaterThan(1); // content sits inside the details
    }
    expect(within(screen.getByText('Journal (1)').closest('details')!).getByText(/ajout/)).toBeTruthy();
  });

  it('Bar follows its value when it changes, with no motion ancestor', async () => {
    const { container, rerender } = render(<Bar value={25} />);
    const fill = () => container.querySelector('[data-bar]') as HTMLElement;
    expect(fill().getAttribute('data-bar')).toBe('0.25');
    expect(fill().style.transform).toMatch(/scaleX\(0\.25\)/);
    rerender(<Bar value={80} />);
    expect(fill().getAttribute('data-bar')).toBe('0.8');
    await waitFor(() => expect(fill().style.transform).toMatch(/scaleX\(0\.8\)/));
  });

  it('shares always print one decimal', async () => {
    stub();
    renderScreen();
    await screen.findByText('Air Liquide');
    expect(screen.getAllByText(/^\d+,\d %$/).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/^\d+ %$/)).toHaveLength(0);
  });

  it('pistes: French status label, raw value for an unknown one', async () => {
    stub();
    const { unmount } = renderScreen();
    expect(await screen.findByText('en suivi')).toBeTruthy();
    expect(screen.queryByText('watching')).toBeNull();
    unmount();
    stub(withPf({ positions: pf.positions.map((p) => (p.ticker === 'WSEM' ? { ...p, watch_note: { ...p.watch_note!, status: 'parked' } } : p)) }));
    renderScreen();
    expect(await screen.findByText('parked')).toBeTruthy();
  });

  it('"Par compte" tooltip lists accounts largest first and the legend says "versé net"', async () => {
    stub(withView({ series: [...view.series].reverse() })); // smallest account first in the data
    const { container } = renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: 'Par compte' }));
    fireEvent.pointerEnter(container.querySelector('rect[data-date="2026-07-16"]')!);
    const tip = screen.getByRole('tooltip').textContent!;
    expect(tip.indexOf('Assurance vie')).toBeLessThan(tip.indexOf('PEA principal')); // 1 050 € before 728 €
    expect(container.querySelector('figcaption')!.textContent).toMatch(/versé net/);
  });

  it('price badges: old quote, ledger price, no quote', async () => {
    const positions = [
      { ...pf.positions[0]!, quote: { price: 182, currency: 'EUR', as_of: '2026-07-01', source: 'yahoo' } },
      pf.positions[1]!,
      { ...pf.positions[0]!, ticker: 'NQ', name: 'Sans cours', quote: null },
      pf.positions[2]!,
    ];
    stub(withPf({ positions }));
    renderScreen();
    expect(await screen.findByText(/cours du 1 juil\./)).toBeTruthy();
    expect(screen.getByText('dernière opération')).toBeTruthy();
    expect(screen.getByText('sans cours')).toBeTruthy();
  });

  it('a line detail row opens on demand', async () => {
    stub();
    renderScreen();
    const b = await screen.findByRole('button', { name: 'Détails AI' });
    expect(b.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Source du cours')).toBeNull();
    fireEvent.click(b);
    expect(b.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Source du cours').parentElement!.textContent).toMatch(/yahoo/);
  });

  it('sorts inside each group', async () => {
    const small = { ...pf.positions[0]!, ticker: 'BB', name: 'Aaa', quantite: 1 };
    stub(withPf({ positions: [...pf.positions, small] }));
    const { container } = renderScreen();
    await screen.findByText('Aaa');
    const order = () => [...container.querySelectorAll('tbody tr td:first-child .font-medium')].map((e) => e.textContent);
    expect(order()).toContain('Aaa');
    expect(order().indexOf('Air Liquide')).toBeLessThan(order().indexOf('Aaa')); // by value
    fireEvent.change(screen.getByLabelText('Trier les lignes'), { target: { value: 'name' } });
    expect(order().indexOf('Aaa')).toBeLessThan(order().indexOf('Air Liquide'));
  });

  it('pistes get their own card (thesis, entry, countdown, price since intro, log) and stay out of the positions table', async () => {
    const priced = pf.positions.map((p) => (p.ticker === 'WSEM' ? { ...p, quote: { price: 22, currency: 'EUR', as_of: '2026-07-16', source: 'yahoo' } } : p));
    stub(withPf({ positions: priced }));
    const { container } = renderScreen();
    const card = (await screen.findByRole('heading', { name: 'Pistes' })).closest('section')!;
    const c = within(card);
    expect(c.getByText('Piste MSCI EM')).toBeTruthy();
    expect(card.textContent).toMatch(/Thèse : Émergents décotés/);
    expect(card.textContent).toMatch(/Entrée : sous 19 €/);
    expect(card.textContent).toMatch(/L’audit tranche avant le 1 septembre 2026 · dans 46 j/);
    expect(card.textContent).toMatch(/22,00\s€.*\+10 %.*20,00\s€/);
    expect(c.getByText('Journal (1)')).toBeTruthy();
    const table = container.querySelector('table')!;
    expect(within(table).queryByText('WSEM')).toBeNull();
    expect(within(table).queryByText('Piste MSCI EM')).toBeNull();
  });

  it('several pistes browse as a carousel: counter, arrows off at the ends, next scrolls to the next card', async () => {
    const second = { ...view.instruments[2]!, ticker: 'OBLI', name: 'Piste obligataire' };
    stub(withView({ instruments: [...view.instruments, second] }));
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    renderScreen();
    const card = (await screen.findByRole('heading', { name: 'Pistes' })).closest('section')!;
    const c = within(card);
    expect(c.getByText('1 / 2')).toBeTruthy();
    expect((c.getByLabelText('Piste précédente') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(c.getByLabelText('Piste suivante'));
    expect(scroll.mock.instances[0]).toBe(c.getByText('Piste obligataire').closest('li'));
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('a single piste has no carousel controls', async () => {
    stub();
    renderScreen();
    await screen.findByRole('heading', { name: 'Pistes' });
    expect(screen.queryByLabelText('Piste suivante')).toBeNull();
  });

  it('a long thesis or entry condition is cut to 4 lines until "Lire la suite"; short ones have no toggle', async () => {
    stub();
    const { unmount } = renderScreen();
    await screen.findByText(/Émergents décotés/);
    expect(screen.queryByRole('button', { name: 'Lire la suite' })).toBeNull();
    unmount();
    const thesis = 'Une thèse longue. '.repeat(12).trim();
    stub(withPf({ positions: pf.positions.map((p) => (p.ticker === 'WSEM' ? { ...p, watch_note: { ...p.watch_note!, thesis } } : p)) }));
    renderScreen();
    const text = (await screen.findByText(thesis)).closest('p')!;
    const entry = screen.getByText('sous 19 €').closest('p')!;
    expect(text.className).toMatch(/line-clamp-4/);
    const more = screen.getByRole('button', { name: 'Lire la suite' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(text.className).not.toMatch(/line-clamp/);
    expect(entry.className).not.toMatch(/line-clamp/); // one toggle opens both texts
    expect(screen.getByRole('button', { name: 'Réduire' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('an overdue piste under watch says so', async () => {
    stub(withPf({ positions: pf.positions.map((p) => (p.ticker === 'WSEM' ? { ...p, watch_note: { ...p.watch_note!, review_by: '2026-07-10' } } : p)) }));
    renderScreen();
    const late = await screen.findByText('en retard de 7 j');
    expect(late.className).toMatch(/text-warn/);
  });

  const byGroup = async () => {
    fireEvent.change(await screen.findByLabelText('Regrouper les lignes'), { target: { value: 'bucket' } });
    return [...document.querySelector('table')!.querySelectorAll('tbody > tr:first-child')].map((tr) => tr.textContent!); // first table = positions
  };

  it('by group, each section header carries its share and the profile’s reference; there is no separate allocation card', async () => {
    stub(withView({ settings: { ...view.settings, profile: { reference_allocation: { Europe: 0.4, Bad: 5 } } } }));
    const { container } = renderScreen();
    const heads = await byGroup();
    // 1050 € of FCPR (no group) outweighs the 728 € of Air Liquide.
    expect(heads).toEqual([expect.stringMatching(/^Sans groupe · 1 ligne59,1\s%1\s050,00\s€/), expect.stringMatching(/^Europe · 1 ligne · repère 40,0\s%40,9\s%728,00\s€/)]);
    expect(container.querySelector('table')!.textContent).not.toMatch(/repère 500/); // a share outside 0..1 is not a reference
    expect(screen.queryByRole('heading', { name: 'Répartition par groupe' })).toBeNull();
  });

  it('section shares stay readable when every line is worth 0 (no NaN)', async () => {
    stub(withPf({ positions: pf.positions.map((p) => (p.quote ? { ...p, quote: { ...p.quote, price: 0 } } : p)) }));
    renderScreen();
    const heads = await byGroup();
    expect(heads.join(' ')).not.toMatch(/NaN/);
    expect(heads[0]).toMatch(/—/);
  });

  it('the audit heads the page: line 1 is the next best action (bold lead as title), the rest is folded', async () => {
    stub(withView({ summary: { date: '2026-07-15', text: '1. **Action du jour : renforcer le PEA.** Versez 500 EUR avant vendredi.\n2. **PEA : aucun ordre.**\n\n- Marché calme.' } }));
    renderScreen();
    const card = (await screen.findByRole('heading', { name: 'Prochaine meilleure action' })).closest('section')!;
    const c = within(card);
    expect(card.textContent).toMatch(/Audit du 15 juillet 2026 · il y a 2 j/);
    expect(c.getByText('Action du jour : renforcer le PEA.').className).toMatch(/text-2xl/); // markdown and list number gone
    expect(c.getByText('Versez 500 EUR avant vendredi.')).toBeTruthy();
    const rest = c.getByText('Reste du résumé (2)').closest('details')!;
    expect(rest.open).toBe(false);
    expect(within(rest).getByText('PEA : aucun ordre.').tagName).toBe('STRONG');
    expect(within(rest).getByText('Marché calme.')).toBeTruthy();
    expect(card.textContent).not.toMatch(/\*\*|1\. /);
    // Above the headline figures.
    expect(card.compareDocumentPosition(screen.getByText('Valeur totale')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.querySelector('.bg-accent')).toBeTruthy(); // accent bar: there is something to do
  });

  it('an audit with nothing to do says so quietly, and a plain first line is the whole title', async () => {
    stub(withView({ summary: { date: '2026-07-16', text: '**Aucune action requise aujourd’hui.** Portefeuille en ligne avec la stratégie.' } }));
    const { unmount } = renderScreen();
    const h = await screen.findByRole('heading', { name: 'Prochaine meilleure action' });
    expect(h.className).toMatch(/text-ok/);
    expect(within(h.closest('section')!).queryByText(/Reste du résumé/)).toBeNull();
    unmount();
    stub(); // 'Rien à signaler.': no bold lead
    renderScreen();
    expect((await screen.findByText('Rien à signaler.')).className).toMatch(/text-2xl/);
  });

  it('pistes show the audit’s confidence in words; an unknown or missing level shows nothing', async () => {
    const withConf = (confidence?: string) => withPf({ positions: pf.positions.map((p) => (p.ticker === 'WSEM' ? { ...p, watch_note: { ...p.watch_note!, confidence } } : p)) });
    stub(withConf('low'));
    const { unmount } = renderScreen();
    expect((await screen.findByText('Confiance faible')).className).toMatch(/text-danger/);
    unmount();
    stub(withConf('sure'));
    renderScreen();
    await screen.findByRole('heading', { name: 'Pistes' });
    expect(screen.queryByText(/Confiance/)).toBeNull();
  });

  it('the carousel holds active pistes only, nearest deadline first; dropped ones are folded below, still editable', async () => {
    const wsem = pf.positions[2]!;
    const mk = (ticker: string, name: string, o: Partial<NonNullable<typeof wsem.watch_note>>) => ({
      pos: { ...wsem, ticker, name, watch_note: { ...wsem.watch_note!, ...o } },
      instr: { ...view.instruments[2]!, ticker, name },
    });
    const extra = [mk('LATE', 'Piste en retard', { review_by: '2026-07-10' }), mk('GONE', 'Piste retirée', { status: 'dropped', review_by: '2026-07-01' })];
    stub({ ...withPf({ positions: [...pf.positions, ...extra.map((e) => e.pos)] }), ...withView({ instruments: [...view.instruments, ...extra.map((e) => e.instr)] }) });
    renderScreen();
    const card = (await screen.findByRole('heading', { name: 'Pistes' })).closest('section')!;
    const c = within(card);
    expect(c.getByText('1 / 2')).toBeTruthy(); // the dropped one is not a card
    const rail = card.querySelector('ul')!;
    expect([...rail.children].map((li) => li.querySelector('p')!.textContent)).toEqual(['Piste en retard', 'Piste MSCI EM']);
    const fold = c.getByText('Pistes retirées par l’audit (1)').closest('details')!;
    expect(fold.open).toBe(false);
    expect(within(fold).getByText('Piste retirée')).toBeTruthy();
    expect(within(fold).getByLabelText('Modifier l’instrument GONE')).toBeTruthy();
    expect(rail.textContent).not.toMatch(/Piste retirée/);
  });

  it('with every piste dropped, the card says none is active and keeps the fold', async () => {
    stub(withPf({ positions: pf.positions.map((p) => (p.ticker === 'WSEM' ? { ...p, watch_note: { ...p.watch_note!, status: 'dropped' } } : p)) }));
    renderScreen();
    const card = (await screen.findByRole('heading', { name: 'Pistes' })).closest('section')!;
    expect(within(card).getByText('Aucune piste active.')).toBeTruthy();
    expect(within(card).getByText('Pistes retirées par l’audit (1)')).toBeTruthy();
    expect(screen.queryByText(/L’audit tranche avant le/)).toBeNull();
  });

  it('by group with no group anywhere, the table says how to get one', async () => {
    stub(withPf({ positions: pf.positions.map((p) => ({ ...p, bucket: '' })) }));
    renderScreen();
    expect(screen.queryByText(/Aucun instrument n’a de groupe/)).toBeNull(); // not in the default, by-account view
    const heads = await byGroup();
    expect(screen.getByText(/Aucun instrument n’a de groupe/)).toBeTruthy();
    expect(heads).toEqual([expect.stringMatching(/^Sans groupe · 2 lignes100,0\s%/)]);
  });

  it('a row carries its group; "Regrouper : groupe" re-sections the table by group and the row then carries its account', async () => {
    stub();
    const { container } = renderScreen();
    await screen.findByLabelText('Regrouper les lignes');
    const table = container.querySelector('table')!;
    const heads = () => [...table.querySelectorAll('tbody > tr:first-child')].map((tr) => tr.textContent!);
    const air = () => within(table).getByText('Air Liquide').closest('tr')!.textContent!;
    // By account (default), largest first.
    expect(heads()).toEqual([expect.stringMatching(/^Assurance vie · 1 ligne59,1\s%1\s050,00\s€/), expect.stringMatching(/^PEA principal · 1 ligne40,9\s%728,00\s€/)]);
    expect(air()).toMatch(/AI · cœur · Europe/);
    fireEvent.change(screen.getByLabelText('Regrouper les lignes'), { target: { value: 'bucket' } });
    // By group: the Répartition card's groups and subtotals, with their lines; nothing is hidden.
    expect(heads()).toEqual([expect.stringMatching(/^Sans groupe · 1 ligne59,1\s%1\s050,00\s€/), expect.stringMatching(/^Europe · 1 ligne40,9\s%728,00\s€/)]);
    expect(air()).toMatch(/AI · cœur · PEA principal/);
    expect(within(table).getByText('Private Equity Fund').closest('tr')!.textContent).toMatch(/FCPR · Assurance vie/);
  });

  it('closed lines are folded away but still editable', async () => {
    const closed = { ticker: 'OLD', name: 'Ancienne ligne', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 0, account: 'pea' };
    stub(withView({ instruments: [...view.instruments, closed] }));
    renderScreen();
    const sum = await screen.findByText('Lignes soldées (1)');
    expect(sum.closest('details')!.open).toBe(false);
    expect(screen.getByLabelText('Modifier l’instrument OLD')).toBeTruthy();
  });

  it('ledger: shows the 10 latest, "Afficher les N transactions" shows all, the ticker filter narrows', async () => {
    const txs = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, at: `2026-07-${String(i + 1).padStart(2, '0')}`, ticker: i < 3 ? 'FCPR' : 'AI', side: 'buy' as const, quantity: 1, unitPrice: 10, fees: 0, note: '' }));
    stub(withPf({ transactions: txs }));
    renderScreen();
    const rows = () => screen.queryAllByLabelText(/^Modifier la transaction/).length;
    await waitFor(() => expect(rows()).toBe(10));
    expect(screen.queryByLabelText('Modifier la transaction 1')).toBeNull(); // oldest hidden
    fireEvent.click(screen.getByRole('button', { name: 'Afficher les 12 transactions' }));
    expect(rows()).toBe(12);
    fireEvent.click(screen.getByRole('button', { name: 'Réduire' }));
    fireEvent.change(screen.getByLabelText('Filtrer par ticker'), { target: { value: 'FCPR' } });
    expect(rows()).toBe(3);
    expect(screen.queryByRole('button', { name: /Afficher les/ })).toBeNull();
  });

  it('keeps the three empty-state texts', async () => {
    stub({ ...withPf({ accounts: [], positions: [], transactions: [] }), ...withView({ instruments: [], series: [], summary: null }) });
    renderScreen();
    expect(await screen.findByText(/Aucun compte\./)).toBeTruthy();
    expect(screen.getByText(/Aucun instrument\./)).toBeTruthy();
    expect(screen.getByText(/Aucune transaction\./)).toBeTruthy();
  });

  it('entry forms are not on the page until their button opens a dialog; a successful write closes it and refreshes', async () => {
    const calls = stub({ '/ui/runner/portfolio/tx': () => ({ body: { ok: true, recorded: 1 } }) });
    renderScreen();
    await screen.findByRole('button', { name: /^Ajouter une transaction/ });
    expect(screen.queryByRole('form', { name: 'Transaction' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    const f = await openForm('Transaction', 'Transaction');
    expect(screen.getByRole('dialog', { name: 'Transaction' })).toBeTruthy();
    type(f.getByLabelText('Date'), '2026-07-20');
    type(f.getByLabelText('Instrument'), 'AI');
    type(f.getByLabelText('Quantité'), '2,5');
    type(f.getByLabelText('Prix unitaire (€)'), '1 234,5');
    type(f.getByLabelText('Frais (€)'), '0,99');
    type(f.getByLabelText('Note (facultatif)'), 'test');
    fireEvent.click(f.getByLabelText(/Opération interne/));
    fireEvent.click(f.getByText('Ajouter la transaction'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    const p = posts(calls)[0]!;
    expect(p.path).toBe('/ui/runner/portfolio/tx');
    expect((p.init!.headers as Record<string, string>)['X-SB-Action']).toBe('1');
    expect(body(p)).toEqual({ at: '2026-07-20', ticker: 'AI', side: 'buy', quantity: 2.5, unitPrice: 1234.5, fees: 0.99, note: 'test', internal: true });
    await waitFor(() => expect(calls.filter((c) => c.path === '/ui/runner/portfolio.json').length).toBeGreaterThan(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('the dialog closes with Escape or its close button; each button opens its own form', async () => {
    stub();
    renderScreen();
    await openForm('Compte', 'Compte');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await openForm('Instrument', 'Instrument');
    fireEvent.click(screen.getByRole('button', { name: 'Fermer' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('refuses a bad quantity client-side and keeps the runner error visible in the open dialog', async () => {
    const calls = stub({ '/ui/runner/portfolio/tx': () => ({ status: 400, body: { error: 'Cannot sell 99 AI: only 4 held.' } }) });
    renderScreen();
    const f = await openForm('Transaction', 'Transaction');
    type(f.getByLabelText('Instrument'), 'AI');
    type(f.getByLabelText('Sens'), 'sell');
    type(f.getByLabelText('Prix unitaire (€)'), '10');
    fireEvent.click(f.getByText('Ajouter la transaction'));
    expect((await f.findByRole('alert')).textContent).toMatch(/Quantité invalide/);
    expect(posts(calls)).toHaveLength(0);
    type(f.getByLabelText('Quantité'), '99');
    fireEvent.click(f.getByText('Ajouter la transaction'));
    await waitFor(() => expect(f.getByRole('alert').textContent).toBe('Cannot sell 99 AI: only 4 held.'));
    expect(screen.getByRole('dialog', { name: 'Transaction' })).toBeTruthy();
  });

  it('editing a ledger row asks for confirmation first, then posts to /tx/:id', async () => {
    const calls = stub({ '/ui/runner/portfolio/tx/2': () => ({ body: { ok: true } }) });
    renderScreen();
    fireEvent.click(await screen.findByLabelText('Modifier la transaction 2'));
    const f = within(box('Transaction'));
    expect((f.getByLabelText('Quantité') as HTMLInputElement).value).toBe('10');
    expect((f.getByLabelText('Frais (€)') as HTMLInputElement).value).toBe('1,5');
    type(f.getByLabelText('Quantité'), '12');
    fireEvent.click(f.getByText('Enregistrer la modification'));
    const dialog = await confirmDialog();
    expect(dialog.textContent).toMatch(/transaction n° 2/);
    expect(posts(calls)).toHaveLength(0); // nothing sent before the yes
    fireEvent.click(within(dialog).getByText('Annuler'));
    expect(screen.queryByRole('dialog', { name: /\?/ })).toBeNull();
    expect(posts(calls)).toHaveLength(0);
    fireEvent.click(f.getByText('Enregistrer la modification'));
    fireEvent.click(within(await confirmDialog()).getByText('Modifier'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.path).toBe('/ui/runner/portfolio/tx/2');
    expect(body(posts(calls)[0]!)).toEqual({ at: '2026-07-02', ticker: 'FCPR', side: 'buy', quantity: 12, unitPrice: 100, fees: 1.5, note: '', internal: false });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull()); // confirmation and form both gone
  });

  it('Escape on the edit confirmation closes only the confirmation, and focus returns inside the form dialog', async () => {
    stub();
    renderScreen();
    fireEvent.click(await screen.findByLabelText('Modifier la transaction 2'));
    const f = within(box('Transaction'));
    const save = f.getByText('Enregistrer la modification');
    save.focus();
    fireEvent.click(save);
    await confirmDialog();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /\?/ })).toBeNull();
    const form = screen.getByRole('dialog', { name: 'Transaction' });
    expect(form.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('prefills the unit price from /portfolio/price without clobbering a typed one', async () => {
    const calls = stub({ '/ui/runner/portfolio/price': () => ({ body: { price: 182.5, asOf: '2026-07-16', currency: 'EUR', source: 'yahoo' } }) });
    renderScreen();
    const f = await openForm('Transaction', 'Transaction');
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
    renderScreen();
    const f = await openForm('Compte', 'Compte');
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
    renderScreen();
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
    renderScreen();
    fireEvent.click(await screen.findByLabelText('Modifier la transaction 2'));
    fireEvent.click(within(box('Transaction')).getByText('Enregistrer la modification'));
    const t = (await confirmDialog()).textContent!;
    expect(t).toMatch(/achat de 1\s001,50\s€/); // 10 × 100 + 1,5 fees
    expect(t).toMatch(/1,50\s€ de frais/);
  });

  it('instrument: ISIN lookup fills the listing, then posts the partial-update body', async () => {
    const calls = stub({
      '/ui/runner/portfolio/lookup': () => ({ body: { isin: 'FR0011871128', results: [{ symbol: 'PSP5.PA', name: 'Amundi PEA S&P 500', exchange: 'Paris', type: 'ETF' }] } }),
      '/ui/runner/portfolio/instrument': () => ({ body: { ok: true } }),
    });
    renderScreen();
    const f = await openForm('Instrument', 'Instrument');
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

  it('instrument: a lookup failure shows the runner message', async () => {
    stub({ '/ui/runner/portfolio/lookup': () => ({ status: 404, body: { error: 'No listing found for XX0000000000 (Yahoo and Boursorama).' } }) });
    renderScreen();
    const f = await openForm('Instrument', 'Instrument');
    type(f.getByLabelText('ISIN'), 'XX0000000000');
    fireEvent.click(f.getByText('Chercher'));
    expect((await f.findByRole('alert')).textContent).toMatch(/No listing found/);
  });

  it('a piste sends its watchNote, keeping the log', async () => {
    const calls = stub({ '/ui/runner/portfolio/instrument': () => ({ body: { ok: true } }) });
    renderScreen();
    fireEvent.click(await screen.findByLabelText('Modifier l’instrument WSEM'));
    const f = within(box('Instrument'));
    type(f.getByLabelText('Thèse'), 'Nouvelle thèse');
    fireEvent.click(f.getByText('Enregistrer l’instrument'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(body(posts(calls)[0]!)).toEqual({
      ticker: 'WSEM', yahooSymbol: 'WSEM.PA', name: 'Piste MSCI EM', watch: true, account: '',
      watchNote: { introduced: '2026-06-01', introPrice: 20, thesis: 'Nouvelle thèse', entryCondition: 'sous 19 €', reviewBy: '2026-09-01', status: 'watching', log: [{ date: '2026-06-01', note: 'ajout' }], confidence: '' },
    });
  });

  it('settings: invalid JSON is refused locally, valid JSON posts {settings: string}', async () => {
    const calls = stub({ '/ui/runner/portfolio/settings': () => ({ body: { ok: true } }) });
    renderScreen();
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
