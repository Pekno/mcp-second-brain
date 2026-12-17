// Dev/preview-only runner payloads (/ui/runner/*) and the brain's /ui/api/status, so the Jobs, Portfolio and
// Status screens render without a runner. Shapes follow runner/src/dashboard.ts; descriptions are the runner's own.
import type { RunnerRun, RunnerSpend, RunnerStatus, StatusView } from '../src/api';
import type { PfJson, PfPosition, PfView } from '../src/portfolio-kit';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const day = (n: number) => iso(n * DAY).slice(0, 10);
const r2 = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------- portfolio
const quote = (price: number, ago = 0, source = 'yahoo') => ({ price, currency: 'EUR', as_of: day(-ago), source });
const pos = (ticker: string, name: string, account: string, bucket: string, role: string, quantite: number, pru: number, q: PfPosition['quote']): PfPosition => ({
  ticker, name, isin: '', yahoo_symbol: `${ticker}.PA`, role, bucket, account, detenu: true, quantite, pru, quote: q, watch_note: null,
});
const HELD: PfPosition[] = [
  pos('WRLD', 'Global Equity UCITS ETF', 'pea', 'World', 'core', 36, 452.1, quote(503.8)),
  pos('SPX', 'US Large Cap UCITS ETF', 'pea', 'US', 'core', 280, 39.6, quote(44.3)),
  pos('EUR', 'European Equity UCITS ETF', 'pea', 'Europe', 'core', 210, 27.8, quote(29.9)),
  pos('EMRG', 'Emerging Markets UCITS ETF', 'pea', 'Emerging', 'satellite', 120, 22.4, quote(21.3)),
  pos('ACME', 'Acme Industrial Gases', 'pea', 'Europe', 'satellite', 15, 158.0, quote(169.2)),
  pos('EURF', 'Euro fund', 'av', 'Euro fund', 'safety', 5400, 1, quote(1.028, 34, 'ledger')),
  pos('GLBU', 'Global Equity (unit-linked)', 'av', 'World', 'core', 21.75, 398.2, quote(441.6, 2, 'boursorama')),
  pos('REIT', 'European Real Estate Fund', 'av', 'Real estate', 'diversification', 25, 195, quote(193.8, 12, 'ledger')),
  pos('BAL', 'Balanced profile (managed)', 'per', 'Profiled', '', 28.4, 142.7, quote(151.9, 3, 'boursorama')),
  pos('CHIP', 'Semiconductor Leader Inc.', 'cto', 'US', 'satellite', 8, 88.5, quote(117.4)),
];
const piste = (ticker: string, name: string, bucket: string, price: number, intro: number, thesis: string, entry: string, reviewIn: number, confidence: string): PfPosition => ({
  ...pos(ticker, name, '', bucket, '', 0, 0, quote(price)), detenu: false, quantite: null, pru: null,
  watch_note: { introduced: day(-40), intro_price: intro, thesis, entry_condition: entry, review_by: day(reviewIn), status: 'watching', confidence, log: [{ date: day(-40), note: 'added' }, { date: day(-12), note: 'still above the threshold' }] },
});
const dropped = (ticker: string, name: string): PfPosition => {
  const p = piste(ticker, name, 'Europe', 120, 131, 'Freight rates recovery', 'below €110', -20, 'low');
  return { ...p, watch_note: { ...p.watch_note!, status: 'dropped' } };
};
const PISTES = [
  piste('ASIA', 'Asia Emerging Markets UCITS ETF', 'Emerging', 19.6, 20.4, 'Asian emerging equities trade at a historically wide discount to US equities while expected earnings growth is comparable. A simple return towards the average valuation would justify a satellite line, without betting on any single country.', 'Enter below €19, or once two quarterly reports in a row confirm the earnings recovery. Still to check: the real weight of China in the index, ongoing charges against eligible alternatives, and the liquidity of the listed share class. Without new money, any entry means a switch.', -3, 'low'),
  piste('BOND', 'Euro Government Bond 7-10Y', 'Bonds', 9.82, 9.7, 'Bond carry becomes attractive again if long rates stabilise: the current yield covers expected inflation and duration cushions a marked slowdown.', '10-year yield above 3.5%', 25, 'high'),
  piste('INFRA', 'European Infrastructure ETF', 'Europe', 96.1, 88.4, 'Public investment plans', 'pullback below €85', 9, 'medium'),
  dropped('SHIP', 'Shipping ETF'),
];
const ACCOUNTS: Array<[string, string, string, boolean]> = [
  ['pea', 'Equity savings plan', 'pea', false], ['av', 'Life insurance', 'av', false], ['per', 'Retirement plan', 'per', true], ['cto', 'Brokerage account', 'cto', false],
];
const accounts: PfJson['accounts'] = ACCOUNTS.map(([id, label, kind, managed]) => {
  const mine = HELD.filter((p) => p.account === id);
  const value = r2(mine.reduce((n, p) => n + p.quantite! * p.quote!.price, 0));
  const invested = r2(mine.reduce((n, p) => n + p.quantite! * p.pru!, 0) + 4);
  return { id, label, kind, currency: 'EUR', managed, value, invested, pnl: r2(value - invested), pnl_pct: r2((value / invested - 1) * 100) };
});
const transactions: PfJson['transactions'] = [
  ...HELD.flatMap((p, i) => [
    { at: day(-200 + i * 7), ticker: p.ticker, side: 'buy' as const, quantity: r2(p.quantite! * 0.7), unitPrice: r2(p.pru! * 0.98), fees: i % 3 ? 0 : 1.99, note: 'opening' },
    { at: day(-60 + i * 5), ticker: p.ticker, side: 'buy' as const, quantity: r2(p.quantite! * 0.3), unitPrice: r2(p.pru! * 1.05), fees: 0, note: i % 2 ? '' : 'monthly top-up' },
  ]),
  { at: day(-9), ticker: 'ACME', side: 'sell' as const, quantity: 3, unitPrice: 166.4, fees: 1.99, note: 'trim' },
].sort((a, b) => a.at.localeCompare(b.at)).map((t, i) => ({ id: i + 1, ...t }));

const N = 90;
const series: PfView['series'] = [...accounts].sort((a, b) => a.id.localeCompare(b.id)).map((a, k) => {
  const points: PfView['series'][number]['points'] = [];
  const invested: PfView['series'][number]['invested'] = [];
  for (let i = N - 1; i >= 0; i--) {
    const t = 1 - i / (N - 1);
    const inv = a.invested * (0.88 + 0.04 * Math.min(3, Math.floor(t * 4))); // three deposits
    const ratio = 0.97 + (a.value / a.invested - 0.97) * t + (i ? 0.02 * Math.sin(i / 5 + k) : 0);
    points.push({ date: day(-i), total: r2(inv * ratio) });
    invested.push({ date: day(-i), total: r2(inv) });
  }
  return { id: a.id, label: a.label, points, invested };
});

const PF: PfJson = { accounts, positions: [...HELD, ...PISTES], transactions };
const VIEW: PfView = {
  instruments: PF.positions.map((p) => ({ ticker: p.ticker, name: p.name, isin: p.isin, yahooSymbol: p.yahoo_symbol, bucket: p.bucket, role: p.role, watch: p.detenu ? 0 : 1, account: p.account })),
  series,
  summary: {
    date: day(-1),
    text: '1. **Today: settle the ASIA idea.** Its review date has passed and the price is still above the entry threshold (€19): extend it by a month or drop it, by Friday.\n2. **Equity savings plan: no order.** Next monthly deposit on the 5th.\n3. Portfolio steady: +0.4% on the day, led by US equities; EMRG stays below its average cost (−4.9%).\n4. Managed retirement plan: nothing to switch.',
  },
  settings: { profile: { currency: 'EUR', objectif: 'Grow capital over the long term.', reference_allocation: { US: 0.5, Europe: 0.5 }, risk_tolerance: 'moderate', horizon: 'long term' }, reddit_subs: ['bogleheads', 'investing'], news_rss: [] },
};

// ---------------------------------------------------------------- jobs
type Job = RunnerStatus['jobs'][number];
const job = (id: string, description: string, schedule: string, o: Partial<Job> = {}): Job => ({
  id, description, running: false, manual: false, schedule, nextRunAt: iso(3 * HOUR), lastRunAt: iso(-21 * HOUR), lastResult: { ok: true, message: '' }, consecutiveFailures: 0, ...o,
});
const manual = { manual: true, nextRunAt: null, lastRunAt: null, lastResult: null };
const spend = (runs: number, minutes: number, tokens: number, costUsd: number): RunnerSpend => ({ runs, ms: minutes * 60_000, calls: runs, turns: runs * 6, tokensIn: tokens * 0.9, tokensOut: tokens * 0.1, costUsd });
const STATUS: RunnerStatus = {
  at: iso(0),
  jobs: [
    job('instagram-bookmarks', 'saved reels → Obsidian notes · every 4h', 'toutes les 240 min', { lastRunAt: iso(-2 * HOUR), nextRunAt: iso(2 * HOUR), lastResult: { ok: true, message: '3 reels imported' } }),
    job('daily-briefing', 'enriched agenda → ntfy push · daily 07:00', 'chaque jour à 07:00'),
    job('investment-audit', 'portfolio audit → vault note · weekdays 18:30', 'chaque jour à 18:30', { lastResult: { ok: false, message: 'claude exited with code 1: Not signed in · token expired and the refresh was refused (invalid_grant)' }, consecutiveFailures: 2 }),
    job('quotes', 'Yahoo quotes → snapshots · every ~60 min', 'toutes les 60 min', { lastRunAt: iso(-35 * 60_000), nextRunAt: iso(25 * 60_000) }),
    job('memory-consolidate', 'dry run: proposed learned notes → state volume, nothing written to the vault · manual', 'toutes les 10080 min', { ...manual, running: true, activity: 'whisper running · file=yt-aaaaaaaaaaa.webm · done=20 % · minutes=41.7', lastRunAt: iso(-9 * DAY), lastResult: { ok: true, message: '6 topics, 14 proposals' } }),
    job('memory-consolidate-apply', 'learned notes → vault (through the brain) · manual', 'toutes les 10080 min', manual),
    job('persona-review', 'dry run: proposed personas + stale facts → state volume, nothing written to the brain · manual', 'toutes les 10080 min', { ...manual, lastRunAt: iso(-2 * DAY), lastResult: { ok: true, message: '3 personas to rewrite' } }),
    job('persona-review-apply', 'rewrite old personas and write guide notes (through the brain) · manual, run the dry run first', 'toutes les 10080 min', manual),
  ],
  claude: { signedIn: true, obtainedAt: iso(-80 * DAY), hasRefresh: false, expired: false, daysLeft: 9 },
  instagram: { ok: true, username: 'demo', checkedAt: iso(-2 * HOUR) },
  spend30: {
    'instagram-bookmarks': spend(164, 212, 4_800_000, 6.41),
    'daily-briefing': spend(30, 41, 1_250_000, 2.18),
    'investment-audit': spend(21, 96, 3_900_000, 7.02),
    quotes: spend(702, 19, 0, 0),
    'memory-consolidate': spend(2, 18, 610_000, 1.12),
    'persona-review': spend(1, 7, 240_000, 0.44),
  },
  daily: Array.from({ length: 30 }, (_, i) => ({ day: day(i - 29), runs: 28 + (i % 5), ms: 11 * 60_000, tokensIn: 300_000, tokensOut: 30_000, costUsd: r2(0.35 + 0.25 * Math.abs(Math.sin(i))) })),
};
const run = (id: number, jobId: string, hoursAgo: number, o: Partial<RunnerRun> = {}): RunnerRun => ({
  id, job: jobId, at: iso(-hoursAgo * HOUR), ok: true, items: 0, message: '', notes: [], notesTotal: 0, ms: 4000, tokensIn: 0, tokensOut: 0, costUsd: 0, ...o,
});
const reelNotes = ['Bookmarks/Instagram/2026-12-17_claude-code-sub-agents.md', 'Bookmarks/Instagram/2026-12-17_docker-healthchecks.md', 'https://www.instagram.com/reel/abc/'];
const RUNS: RunnerRun[] = [
  run(60, 'quotes', 0.6, { items: 12 }),
  run(59, 'quotes', 1.6, { items: 12 }),
  run(58, 'instagram-bookmarks', 2, { items: 3, message: '3 reels imported', notes: reelNotes, notesTotal: 3, ms: 96_000, tokensIn: 41_000, tokensOut: 3_900, costUsd: 0.06 }),
  run(57, 'quotes', 2.6, { items: 12 }),
  run(56, 'quotes', 3.6, { items: 11, message: '1 quote unavailable (REIT): last transaction used' }),
  run(55, 'instagram-bookmarks', 6, { message: 'no new reel', ms: 9000 }),
  run(54, 'daily-briefing', 21, { items: 7, message: 'briefing sent (7 items)', ms: 82_000, tokensIn: 38_000, tokensOut: 2_600, costUsd: 0.07 }),
  run(53, 'investment-audit', 21.5, { ok: false, message: 'claude exited with code 1: Not signed in · token expired and the refresh was refused (invalid_grant)', ms: 3000 }),
  run(52, 'quotes', 22, { items: 12 }),
  run(51, 'persona-review', 48, { items: 3, message: '3 personas to rewrite, 5 outdated sentences flagged', notes: ['persona-review-dry/finance.md', 'persona-review-dry/projects.md', 'persona-review-dry/house.md'], notesTotal: 3, ms: 420_000, tokensIn: 215_000, tokensOut: 25_000, costUsd: 0.44 }),
  run(50, 'investment-audit', 45.5, { ok: false, message: 'claude exited with code 1: Not signed in · token expired and the refresh was refused (invalid_grant)', ms: 3000 }),
  run(49, 'investment-audit', 69.5, { items: 12, message: 'audit written', notes: ['Finance/Investing/Audits/2026-12-14.md'], notesTotal: 1, ms: 274_000, tokensIn: 170_000, tokensOut: 16_000, costUsd: 0.33 }),
];

// ---------------------------------------------------------------- brain status
const svc = (id: string, external: boolean, capabilities: string[], ms: number | null, detail?: string) => ({
  id, external, capabilities, probe: ms === null ? { ok: false, ms: 0, detail } : { ok: true, ms },
});
const BRAIN_STATUS: StatusView = {
  brain: { version: '1.0.0', startedAt: iso(-3 * DAY - 5 * HOUR), uptimeSec: 3 * 86_400 + 5 * 3600 },
  services: [
    svc('obsidian', false, ['search', 'read', 'write', 'tag', 'relations', 'agenda'], 12),
    svc('paperless', true, ['search', 'read', 'tag', 'relations'], 48),
    svc('github', true, ['search', 'read', 'agenda'], 210),
    svc('immich', true, ['search', 'read', 'tag', 'relations'], null, 'fetch failed: ECONNREFUSED'),
    svc('runner', false, ['search', 'read'], 6),
  ],
  ntfy: true,
  memory: { enabled: true, notes: 1284 },
  tools: {
    days: 30,
    byTool: [['search_knowledge', 412, 3, 180], ['get_note', 298, 0, 35], ['create_note', 141, 2, 90], ['get_agenda', 96, 0, 60], ['get_portfolio', 54, 1, 22], ['tag_resource', 31, 0, 140]]
      .map(([tool, calls, errors, avgMs]) => ({ tool: String(tool), calls: Number(calls), errors: Number(errors), avgMs: Number(avgMs), maxMs: Number(avgMs) * 6 })),
    byClient: [{ client: 'claude.ai', calls: 610, errors: 4 }, { client: 'brain-runner', calls: 388, errors: 2 }, { client: 'claude-code', calls: 34, errors: 0 }],
    daily: Array.from({ length: 30 }, (_, i) => ({ day: day(i - 29), calls: 18 + ((i * 13) % 37), errors: i % 9 === 0 ? 2 : 0 })),
  },
};

export const RUNNER_FIXTURES: Record<string, unknown> = {
  '/ui/runner/status.json': STATUS,
  '/ui/runner/runs.json': { runs: RUNS },
  '/ui/runner/dry-runs.json': {
    dirs: [
      { dir: 'persona-review-dry', files: [{ name: 'topic-a.md', size: 640, mtime: iso(-3 * HOUR) }, { name: 'topic-a__sub.md', size: 420, mtime: iso(-4 * HOUR) }] },
      { dir: 'consolidate-dry', files: [{ name: 'topic-b.md', size: 900, mtime: iso(-DAY) }] },
      { dir: 'veille-link-dry', files: [] },
      { dir: 'people-ingest-dry', files: [] },
    ],
  },
  '/ui/runner/portfolio.json': PF,
  '/ui/runner/portfolio/view.json': VIEW,
  '/ui/api/status': BRAIN_STATUS,
};
