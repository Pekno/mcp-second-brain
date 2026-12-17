import { reloadForSignIn } from './api';

export const P = '/ui/runner/portfolio';

const fmtEur = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' });
export const eur = (n: number) => fmtEur.format(n);
export const signedEur = (n: number) => `${n >= 0 ? '+' : ''}${eur(n)}`;
const fmtQty = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 4 });
export const qty = (n: number) => fmtQty.format(n);
export const pct = (n: number) => `${n >= 0 ? '+' : ''}${new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 }).format(n)} %`;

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
