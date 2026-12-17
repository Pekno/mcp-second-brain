import type { Account, Instrument, RunnerDb, Snapshot, Transaction } from './db.js';

/**
 * Pure portfolio derivation over DB rows — the ledger (transactions) is the source of
 * truth; positions, PRU and value history are always computed, never stored.
 */

export interface Position {
  ticker: string;
  quantity: number;
  /** Weighted-average buy price incl. fees (standard PEA PRU: moves on buys, not sells). */
  pru: number | null;
  detenu: boolean;
}

/**
 * Money one ledger row moves into the envelope: a buy costs amount + fees, a sell returns amount − fees.
 * Fees are a cost on both sides, so they raise net money in either way.
 */
export function cashIn(t: Transaction): number {
  const amount = t.quantity * t.unitPrice;
  return t.side === 'buy' ? amount + t.fees : -(amount - t.fees);
}

/** Current quantity + PRU per ticker, replayed from the dated ledger. */
export function derivePositions(transactions: Transaction[]): Map<string, Position> {
  const positions = new Map<string, Position>();
  for (const t of transactions) {
    const p = positions.get(t.ticker) ?? { ticker: t.ticker, quantity: 0, pru: null, detenu: false };
    if (t.side === 'buy') {
      const cost = (p.pru ?? 0) * p.quantity + t.unitPrice * t.quantity + t.fees;
      p.quantity += t.quantity;
      p.pru = p.quantity > 0 ? cost / p.quantity : null;
    } else {
      p.quantity -= t.quantity;
      if (p.quantity <= 0) {
        p.quantity = Math.max(0, p.quantity);
        if (p.quantity === 0) p.pru = null; // line closed; a re-entry starts a fresh PRU
      }
    }
    p.detenu = p.quantity > 0;
    positions.set(t.ticker, p);
  }
  return positions;
}

/** Quantity held per ticker as of a date (inclusive) — for valuing historic snapshots. */
export function quantitiesAsOf(transactions: Transaction[], date: string): Map<string, number> {
  const qty = new Map<string, number>();
  for (const t of transactions) {
    if (t.at > date) break; // ledger is ordered by (at, id)
    const q = qty.get(t.ticker) ?? 0;
    qty.set(t.ticker, t.side === 'buy' ? q + t.quantity : q - t.quantity);
  }
  return qty;
}

export interface ValuePoint {
  date: string;
  total: number;
}

/**
 * Total value per snapshot date: Σ quantity-as-of-date × last price known on that date.
 *
 * Prices are carried forward, NOT read only from that day's rows: holdings are quoted at different
 * rhythms (a listed ETF daily, an FCPR monthly), so counting only same-day snapshots would drop the
 * sparse lines out of every intermediate total and put them back on their own days — a sawtooth that
 * is an artefact of the quote calendar, not of the portfolio. A line contributes from its first
 * known price onward. `tickers`, when given, restricts the series to those lines — how one account's
 * own curve is cut.
 */
export function valueSeries(
  transactions: Transaction[],
  snapshots: Snapshot[],
  tickers?: ReadonlySet<string>,
): ValuePoint[] {
  const mine = (ticker: string): boolean => !tickers || tickers.has(ticker);
  // Dated price events, ledger first so a real snapshot overrides it on the same day. Every ledger
  // row carries the unit price of its own day — on a provider statement that IS the valeur de part —
  // so the history predating the quote poller is already in the data and the curve can start at the
  // first operation instead of at the day polling began.
  const events = new Map<string, Map<string, number>>();
  const put = (date: string, ticker: string, price: number): void => {
    const at = events.get(date) ?? new Map<string, number>();
    at.set(ticker, price);
    events.set(date, at);
  };
  for (const t of transactions) if (mine(t.ticker)) put(t.at, t.ticker, t.unitPrice);
  for (const s of snapshots) if (mine(s.ticker)) put(s.date, s.ticker, s.price);

  const price = new Map<string, number>();
  const points: ValuePoint[] = [];
  for (const [date, at] of [...events.entries()].sort()) {
    for (const [ticker, p] of at) price.set(ticker, p);
    const qty = quantitiesAsOf(transactions, date);
    let total = 0;
    for (const [ticker, p] of price) total += (qty.get(ticker) ?? 0) * p;
    points.push({ date, total });
  }
  return points;
}

/**
 * Net money in as of each date of the value series — the cost-basis baseline the value curve is read
 * against. Without it a step up is ambiguous: a versement and a market rally look identical.
 */
export function investedSeries(
  transactions: Transaction[],
  dates: string[],
  tickers?: ReadonlySet<string>,
): ValuePoint[] {
  const rows = transactions.filter((t) => !tickers || tickers.has(t.ticker));
  return dates.map((date) => ({
    date,
    total: rows
      .filter((t) => t.at <= date)
      .reduce((n, t) => n + cashIn(t), 0),
  }));
}

/**
 * Latest known price per ticker — the "current quote" both views join against.
 *
 * A line no quote source covers (an unlisted FCPR, private equity, an exotic UC) falls back to the
 * unit price of its own most recent ledger operation: on a provider statement that price IS the
 * valeur de part of that day, which is the only valuation such a fund has. Tagged `source: 'ledger'`
 * and dated that operation, so a stale one shows as stale instead of passing for a quote. A real
 * snapshot always wins, whatever their dates — the fallback fills a hole, it never competes.
 */
function latestByTicker(snapshots: Snapshot[], transactions: Transaction[] = []): Map<string, Snapshot> {
  const latest = new Map<string, Snapshot>();
  for (const s of snapshots) {
    const prev = latest.get(s.ticker);
    if (!prev || s.date > prev.date) latest.set(s.ticker, s);
  }
  const fromLedger = new Map<string, Snapshot>();
  for (const t of transactions) {
    if (latest.has(t.ticker)) continue; // quoted line — the ledger has nothing to add
    const prev = fromLedger.get(t.ticker);
    if (!prev || t.at >= prev.date) {
      fromLedger.set(t.ticker, { date: t.at, ticker: t.ticker, price: t.unitPrice, currency: 'EUR', source: 'ledger' });
    }
  }
  for (const [ticker, s] of fromLedger) latest.set(ticker, s);
  return latest;
}

export interface PositionView extends Position {
  name: string;
  bucket: string;
  account: string;
  latestPrice: number | null;
  latestPriceDate: string | null;
  value: number | null;
  /** Latent P&L in EUR ((price − pru) × qty) and %, when both price and pru are known. */
  pnl: number | null;
  pnlPct: number | null;
}

/**
 * Positions joined with instruments + latest snapshot — the dashboard table. PRU is derived the same
 * way whatever the envelope: a gestion-pilotée contract still has an exact cost basis as long as its
 * ledger carries the real operations (an insurer relevé de situation replays to its stated PRM to the
 * cent). `managed` bounds what may be *advised*, not what may be computed.
 */
export function positionViews(
  instruments: Instrument[],
  transactions: Transaction[],
  snapshots: Snapshot[],
): PositionView[] {
  const positions = derivePositions(transactions);
  const latest = latestByTicker(snapshots, transactions);
  return instruments.map((i) => {
    const account = i.account ?? '';
    const p = positions.get(i.ticker) ?? { ticker: i.ticker, quantity: 0, pru: null, detenu: false };
    const snap = latest.get(i.ticker) ?? null;
    const value = snap && p.quantity > 0 ? p.quantity * snap.price : null;
    const pnl = snap && p.pru !== null && p.quantity > 0 ? (snap.price - p.pru) * p.quantity : null;
    const pnlPct = snap && p.pru !== null && p.pru > 0 ? (snap.price / p.pru - 1) * 100 : null;
    return {
      ...p,
      name: i.name,
      bucket: i.bucket,
      account,
      latestPrice: snap?.price ?? null,
      latestPriceDate: snap?.date ?? null,
      value,
      pnl,
      pnlPct,
    };
  });
}

export interface AccountView extends Account {
  /** Σ value of the account's held lines (null quotes contribute 0). */
  value: number;
  lines: number;
  /** Net money in: Σ buys − Σ sells over this account's ledger. Never stored — always derived. */
  invested: number;
  /** value − invested, and the same as a % — null while nothing has been invested. */
  pnl: number | null;
  pnlPct: number | null;
}

/**
 * Per-envelope totals.
 *
 * `invested` is what actually went in, read off the ledger: an arbitrage contributes zero (its sells
 * fund its buys to the cent), a versement is buys only, management fees and withdrawals are sells
 * only. So it sits slightly BELOW the provider's headline "apports" figure — by exactly the fees
 * taken since inception — and this P&L is the one that counts them as the cost they are.
 */
export function accountViews(
  accounts: Account[],
  positions: PositionView[],
  transactions: Transaction[],
): AccountView[] {
  const accountOf = new Map(positions.map((p) => [p.ticker, p.account]));
  const invested = new Map<string, number>();
  for (const t of transactions) {
    const id = accountOf.get(t.ticker);
    if (id === undefined) continue;
    invested.set(id, (invested.get(id) ?? 0) + cashIn(t));
  }
  return accounts.map((a) => {
    const mine = positions.filter((p) => p.account === a.id && p.detenu);
    const value = mine.reduce((n, p) => n + (p.value ?? 0), 0);
    const inv = invested.get(a.id) ?? 0;
    return {
      ...a,
      value,
      lines: mine.length,
      invested: inv,
      pnl: inv > 0 ? value - inv : null,
      pnlPct: inv > 0 ? (value / inv - 1) * 100 : null,
    };
  });
}

/**
 * The portfolio.json the audit prompt reads — exact claude-pea shape: profile fields from
 * settings, positions derived from the ledger (watch lines ride along as detenu:false pistes).
 */
export function composePortfolioJson(db: RunnerDb): Record<string, unknown> {
  const parse = (key: string, fallback: unknown): unknown => {
    try {
      return JSON.parse(db.getSetting(key) ?? '');
    } catch {
      return fallback;
    }
  };
  const profile = parse('profile', {}) as Record<string, unknown>;
  const instruments = db.instruments();
  const accounts = db.accounts();
  const watchNotes = new Map(db.watchNotes().map((n) => [n.ticker, n]));
  const latest = latestByTicker(db.snapshots(), db.transactions());
  const views = positionViews(instruments, db.transactions(), db.snapshots());
  const byTicker = new Map(views.map((v) => [v.ticker, v]));
  const round3 = (n: number): number => Math.round(n * 1000) / 1000;
  const round2 = (n: number): number => Math.round(n * 100) / 100;
  return {
    ...profile,
    accounts: accountViews(accounts, views, db.transactions()).map((a) => ({
      id: a.id,
      label: a.label,
      kind: a.kind,
      currency: a.currency,
      managed: a.managed === 1,
      value: round2(a.value),
      invested: round2(a.invested),
      pnl: a.pnl === null ? null : round2(a.pnl),
      pnl_pct: a.pnlPct === null ? null : round2(a.pnlPct),
    })),
    positions: instruments.map((i) => {
      const p = byTicker.get(i.ticker);
      const held = p?.detenu === true;
      const snap = latest.get(i.ticker);
      const wn = watchNotes.get(i.ticker);
      return {
        ticker: i.ticker,
        name: i.name,
        isin: i.isin,
        yahoo_symbol: i.yahooSymbol,
        role: i.role,
        bucket: i.bucket,
        account: i.account ?? '',
        detenu: held,
        quantite: held ? round3(p!.quantity) : null,
        pru: held && p!.pru !== null ? round3(p!.pru) : null,
        // Pre-collected by the quotes job — the audit agent copies it and only re-fetches gaps.
        quote: snap ? { price: snap.price, currency: snap.currency, as_of: snap.date, source: snap.source } : null,
        // The audit's watchlist memory (thesis / entry condition / review deadline), when the
        // line has one — written via upsert_instrument's `watch_note`.
        watch_note: wn
          ? {
              introduced: wn.introduced,
              intro_price: wn.introPrice,
              thesis: wn.thesis,
              entry_condition: wn.entryCondition,
              review_by: wn.reviewBy,
              status: wn.status,
              log: wn.log,
              confidence: wn.confidence,
            }
          : null,
      };
    }),
    reddit_subs: parse('reddit_subs', []),
    news_rss: parse('news_rss', []),
  };
}
