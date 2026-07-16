import type { Instrument, RunnerDb, Snapshot, Transaction } from './db.js';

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
 * Total portfolio value per snapshot date: Σ quantity-as-of-date × snapshot price.
 * A position without a quote that day is simply absent from that day's total.
 */
export function valueSeries(transactions: Transaction[], snapshots: Snapshot[]): ValuePoint[] {
  const byDate = new Map<string, Snapshot[]>();
  for (const s of snapshots) byDate.set(s.date, [...(byDate.get(s.date) ?? []), s]);
  const points: ValuePoint[] = [];
  for (const [date, snaps] of [...byDate.entries()].sort()) {
    const qty = quantitiesAsOf(transactions, date);
    let total = 0;
    for (const s of snaps) total += (qty.get(s.ticker) ?? 0) * s.price;
    points.push({ date, total });
  }
  return points;
}

/** Latest snapshot per ticker (by date) — the "current quote" both views join against. */
function latestByTicker(snapshots: Snapshot[]): Map<string, Snapshot> {
  const latest = new Map<string, Snapshot>();
  for (const s of snapshots) {
    const prev = latest.get(s.ticker);
    if (!prev || s.date > prev.date) latest.set(s.ticker, s);
  }
  return latest;
}

export interface PositionView extends Position {
  name: string;
  bucket: string;
  latestPrice: number | null;
  latestPriceDate: string | null;
  value: number | null;
  /** Latent P&L in EUR ((price − pru) × qty) and %, when both price and pru are known. */
  pnl: number | null;
  pnlPct: number | null;
}

/** Positions joined with instruments + latest snapshot — the dashboard table. */
export function positionViews(
  instruments: Instrument[],
  transactions: Transaction[],
  snapshots: Snapshot[],
): PositionView[] {
  const positions = derivePositions(transactions);
  const latest = latestByTicker(snapshots);
  return instruments.map((i) => {
    const p = positions.get(i.ticker) ?? { ticker: i.ticker, quantity: 0, pru: null, detenu: false };
    const snap = latest.get(i.ticker) ?? null;
    const value = snap && p.quantity > 0 ? p.quantity * snap.price : null;
    const pnl = snap && p.pru !== null && p.quantity > 0 ? (snap.price - p.pru) * p.quantity : null;
    const pnlPct = snap && p.pru !== null && p.pru > 0 ? (snap.price / p.pru - 1) * 100 : null;
    return {
      ...p,
      name: i.name,
      bucket: i.bucket,
      latestPrice: snap?.price ?? null,
      latestPriceDate: snap?.date ?? null,
      value,
      pnl,
      pnlPct,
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
  const positions = derivePositions(db.transactions());
  const latest = latestByTicker(db.snapshots());
  const round3 = (n: number): number => Math.round(n * 1000) / 1000;
  return {
    ...profile,
    positions: db.instruments().map((i) => {
      const p = positions.get(i.ticker);
      const held = (p?.quantity ?? 0) > 0;
      const snap = latest.get(i.ticker);
      return {
        ticker: i.ticker,
        name: i.name,
        isin: i.isin,
        yahoo_symbol: i.yahooSymbol,
        role: i.role,
        bucket: i.bucket,
        detenu: held,
        quantite: held ? round3(p!.quantity) : null,
        pru: held && p!.pru !== null ? round3(p!.pru) : null,
        // Pre-collected by the quotes job — the audit agent copies it and only re-fetches gaps.
        quote: snap ? { price: snap.price, currency: snap.currency, as_of: snap.date, source: snap.source } : null,
      };
    }),
    reddit_subs: parse('reddit_subs', []),
    news_rss: parse('news_rss', []),
  };
}
