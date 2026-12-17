import { reloadForSignIn } from './api';

export const P = '/ui/runner/portfolio';

const fmtEur = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' });
export const eur = (n: number) => fmtEur.format(n);
// exceptZero looks at the rounded value: -0,3 € at 0 decimals prints "0 €", not "-0 €".
const fmtSigned = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', signDisplay: 'exceptZero' });
export const signedEur = (n: number) => fmtSigned.format(n);
const fmtQty = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 4 });
export const qty = (n: number) => fmtQty.format(n);
const fmtPct = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1, signDisplay: 'exceptZero' });
export const pct = (n: number) => `${fmtPct.format(n)} %`;

/** "1 234,56" / "1234.5" / "12,5" -> number; null when it is not a plain number. */
export function parseNum(raw: string): number | null {
  const s = raw.replace(/[\s  ]/g, '').replace(',', '.');
  return s !== '' && /^-?\d*\.?\d+$/.test(s) ? Number(s) : null;
}

export interface PfAccount {
  id: string;
  label: string;
  kind: string;
  currency: string;
  managed: boolean;
  value: number;
  invested: number;
  pnl: number | null;
  pnl_pct: number | null;
}
export interface WatchNote {
  introduced: string;
  intro_price: number | null;
  thesis: string;
  entry_condition: string;
  review_by: string;
  status: string;
  log: Array<{ date: string; note: string }>;
  /** high | medium | low, written by the audit; absent or '' = not rated. */
  confidence?: string;
}
export interface PfPosition {
  ticker: string;
  name: string;
  isin: string;
  yahoo_symbol: string;
  role: string;
  bucket: string;
  account: string;
  detenu: boolean;
  quantite: number | null;
  pru: number | null;
  quote: { price: number; currency: string; as_of: string; source: string } | null;
  watch_note: WatchNote | null;
}
export interface PfTx {
  id: number;
  at: string;
  ticker: string;
  side: 'buy' | 'sell';
  quantity: number;
  unitPrice: number;
  fees: number;
  note: string;
}
/** `GET /portfolio.json` (the part the screen reads). */
export interface PfJson {
  accounts: PfAccount[];
  positions: PfPosition[];
  transactions: PfTx[];
}
export interface PfInstrument {
  ticker: string;
  name: string;
  isin: string;
  yahooSymbol: string;
  bucket: string;
  role: string;
  watch: number;
  account?: string;
}
export interface PfPoint {
  date: string;
  total: number;
}
export interface PfSeries {
  id: string;
  label: string;
  points: PfPoint[];
  invested: PfPoint[];
}
/** `GET /portfolio/view.json`. */
export interface PfView {
  instruments: PfInstrument[];
  series: PfSeries[];
  summary: { date: string; text: string } | null;
  settings: { profile: unknown; reddit_subs: unknown; news_rss: unknown };
}

/** GET a runner JSON; on a non-2xx throws the runner's own `error`. */
export async function readJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin' });
  if (res.status === 401) reloadForSignIn();
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof json.error === 'string' && json.error ? json.error : `${path}: ${res.status}`);
  return json as T;
}

/** Local calendar date (the owner's day, not UTC's). */
export const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Plain decimal-comma text for prefilling inputs: never exponent notation, no trailing zeros. */
export const plainNum = (n: number) => n.toFixed(10).replace(/\.?0+$/, '').replace('.', ',') || '0';

// ---------------------------------------------------------------- display + derived figures (pure)
const fmtEur0 = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
export const eur0 = (n: number) => fmtEur0.format(n);
const fmtSigned0 = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0, signDisplay: 'exceptZero' });
export const signedEur0 = (n: number) => fmtSigned0.format(n);
const fmt1 = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });
/** Axis label: 950 € · 1,5 k€ · 2 M€. */
export const shortEur = (n: number) => (Math.abs(n) >= 1e6 ? `${fmt1.format(n / 1e6)} M€` : Math.abs(n) >= 1000 ? `${fmt1.format(n / 1000)} k€` : `${fmt1.format(n)} €`);
const fmt1f = new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
export const share = (n: number) => `${fmt1f.format(n)} %`;

const ms = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
export const daysBetween = (from: string, to: string) => Math.round((ms(to) - ms(from)) / 86_400_000);
export const shortDate = (iso: string, year = false) =>
  new Date(ms(iso)).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
export const longDate = (iso: string) => new Date(ms(iso)).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
export const agoText = (days: number) => (days <= 0 ? 'aujourd’hui' : days === 1 ? 'hier' : `il y a ${days} j`);

/** 1/2/5 × 10ⁿ ticks inside [lo, hi]: the smallest such step that leaves at most `want` of them. */
export function niceTicks(lo: number, hi: number, want = 4): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const e0 = Math.floor(Math.log10(span / want)) - 1;
  for (let e = e0; e < e0 + 4; e++) {
    for (const f of [1, 2, 5]) {
      const step = f * 10 ** e;
      const first = Math.ceil(lo / step - 1e-9);
      const last = Math.floor(hi / step + 1e-9);
      if (last - first + 1 <= want) return Array.from({ length: Math.max(1, last - first + 1) }, (_, i) => Number(((first + i) * step).toFixed(10)));
    }
  }
  return [lo];
}

export const STALE_DAYS = 5;
export type QuoteState = 'none' | 'ledger' | 'stale' | 'fresh';
/** `ledger` = the price is the last transaction's, not a market quote; `stale` = a market quote older than STALE_DAYS. */
export function quoteState(q: PfPosition['quote'], now: string): QuoteState {
  if (!q) return 'none';
  if (q.source === 'ledger') return 'ledger';
  return daysBetween(q.as_of, now) > STALE_DAYS ? 'stale' : 'fresh';
}

/** Value, latent gain and gain % of a line from its quote and PRU; null where it cannot be said. */
export function lineStats(p: PfPosition): { value: number | null; pnl: number | null; pct: number | null } {
  const price = p.quote?.price ?? null;
  const q = p.detenu ? (p.quantite ?? 0) : 0;
  return {
    value: price !== null && q > 0 ? q * price : null,
    pnl: price !== null && p.pru !== null && q > 0 ? (price - p.pru) * q : null,
    pct: price !== null && p.pru ? (price / p.pru - 1) * 100 : null,
  };
}

export interface Totals {
  value: number;
  invested: number | null;
  gain: number | null;
  gainPct: number | null;
  asOf: string | null;
  /** Held lines whose price is missing, the last transaction's, or older than STALE_DAYS. */
  degraded: number;
  /** Held lines outside every account (not in the figures above when accounts exist). */
  loose: { lines: number; value: number } | null;
}

/**
 * Headline money. With accounts: the runner's own account figures (so they match the cards and the chart).
 * Without: quantity × price over held priced lines, invested from the series' last point.
 */
export function portfolioTotals(pf: Pick<PfJson, 'accounts' | 'positions'>, series: PfSeries[], now = today()): Totals {
  const held = pf.positions.filter((p) => p.detenu);
  const priced = held.filter((p) => p.quote);
  const ids = new Set(pf.accounts.map((a) => a.id));
  const looseLines = pf.accounts.length ? held.filter((p) => !ids.has(p.account)) : [];
  const lineValue = (ps: PfPosition[]) => ps.reduce((n, p) => n + (lineStats(p).value ?? 0), 0);
  let value: number;
  let invested: number | null;
  if (pf.accounts.length) {
    value = pf.accounts.reduce((n, a) => n + a.value, 0);
    invested = pf.accounts.reduce((n, a) => n + a.invested, 0);
  } else {
    value = lineValue(priced);
    const last = series.flatMap((s) => s.invested.slice(-1));
    invested = last.length ? last.reduce((n, p) => n + p.total, 0) : null;
  }
  const gain = invested === null ? null : value - invested;
  return {
    value,
    invested,
    gain,
    gainPct: gain !== null && invested ? (gain / invested) * 100 : null,
    asOf: priced.filter((p) => p.quote!.source !== 'ledger').map((p) => p.quote!.as_of).sort().pop() ?? null, // market quotes only
    degraded: held.filter((p) => quoteState(p.quote, now) !== 'fresh').length,
    loose: looseLines.length ? { lines: looseLines.length, value: lineValue(looseLines) } : null,
  };
}

/** Sum of the account series over the union of dates; each account carried forward from its last point at or before the date (0 before its first). */
export function totalSeries(series: PfSeries[]): PfSeries {
  const dates = [...new Set(series.flatMap((s) => [...s.points, ...s.invested].map((p) => p.date)))].sort();
  const sum = (pick: (s: PfSeries) => PfPoint[]): PfPoint[] => {
    const lines = series.map((s) => [...pick(s)].sort((a, b) => a.date.localeCompare(b.date)));
    const at = lines.map(() => -1);
    return dates.map((date) => ({
      date,
      total: lines.reduce((n, pts, k) => {
        while (at[k]! + 1 < pts.length && pts[at[k]! + 1]!.date <= date) at[k]!++;
        return n + (at[k]! >= 0 ? pts[at[k]!]!.total : 0);
      }, 0),
    }));
  };
  return { id: 'total', label: 'Total', points: sum((s) => s.points), invested: sum((s) => s.invested) };
}

export type Range = '1M' | '3M' | '1A' | 'Max';
export const RANGES: Range[] = ['1M', '3M', '1A', 'Max'];
const MONTHS: Record<Range, number> = { '1M': 1, '3M': 3, '1A': 12, Max: 0 };
/** First date kept for `range`, counted back from the series' own last date ('' = everything). */
export function rangeStart(range: Range, end: string): string {
  if (!MONTHS[range]) return '';
  const e = new Date(ms(end));
  // Day clamped to the target month's last day (31 March − 1 month = 28 February, not 3 March).
  const last = new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth() - MONTHS[range] + 1, 0));
  last.setUTCDate(Math.min(e.getUTCDate(), last.getUTCDate()));
  return last.toISOString().slice(0, 10);
}
export const clipSeries = (s: PfSeries, from: string): PfSeries => ({ ...s, points: s.points.filter((p) => p.date >= from), invested: s.invested.filter((p) => p.date >= from) });

/** Over a series' span: change in value, of which net deposits, and the change in gain (value change − deposits). */
export function periodChange(s: PfSeries): { from: string; to: string; dValue: number; dDeposits: number; dGain: number } | null {
  const a = s.points[0];
  const b = s.points[s.points.length - 1];
  if (!a || !b || a === b) return null;
  const inv = (date: string) => s.invested.find((p) => p.date === date)?.total ?? 0;
  const dValue = b.total - a.total;
  const dDeposits = inv(b.date) - inv(a.date);
  return { from: a.date, to: b.date, dValue, dDeposits, dGain: dValue - dDeposits };
}

/** Held, valued lines grouped by `bucket` ("" = no group), heaviest first. */
export function allocation(positions: PfPosition[]): Array<{ bucket: string; value: number; weight: number }> {
  const by = new Map<string, number>();
  for (const p of positions) {
    const v = lineStats(p).value;
    if (p.detenu && v !== null) by.set(p.bucket, (by.get(p.bucket) ?? 0) + v);
  }
  const total = [...by.values()].reduce((n, v) => n + v, 0);
  if (!(total > 0)) return [];
  return [...by].map(([bucket, value]) => ({ bucket, value, weight: (value / total) * 100 })).sort((a, b) => b.value - a.value);
}

/** `profile.reference_allocation` as { bucket: share in % } when it is an object of numbers within 0..1; else {}. */
export function referenceAllocation(profile: unknown): Record<string, number> {
  const r = profile && typeof profile === 'object' ? (profile as Record<string, unknown>).reference_allocation : null;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(r)) if (typeof v === 'number' && v >= 0 && v <= 1) out[k] = v * 100;
  return out;
}
