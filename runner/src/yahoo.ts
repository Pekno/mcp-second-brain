/**
 * Yahoo Finance daily-close lookup — the one Yahoo parse in the runner, shared by the
 * dashboard's /portfolio/price route and the deterministic quotes job. Yahoo sometimes
 * 403s the server IP; callers keep their own fallback (snapshots table / audit agent).
 */

export interface YahooClose {
  price: number;
  /** YYYY-MM-DD of the close bar — the trading date, not the fetch date. */
  asOf: string;
  currency: string;
}

/**
 * Last daily close at/before `date` (YYYY-MM-DD) from Yahoo's chart API. Called with
 * date = today, the current day's bar ticks with the live price intraday, so this also
 * serves as "latest price". Throws on HTTP failure or when no close lands in the window.
 */
export async function fetchYahooClose(
  symbol: string,
  date: string,
  fetchImpl: typeof fetch = fetch,
): Promise<YahooClose> {
  const end = Date.parse(`${date}T23:59:59Z`);
  // 8-day window so weekends/holidays still yield the previous close.
  const start = Math.floor((end - 8 * 86_400_000) / 1000);
  const r = await fetchImpl(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${start}&period2=${Math.floor(end / 1000)}&interval=1d`,
    { headers: { 'User-Agent': 'Mozilla/5.0' } },
  );
  if (!r.ok) throw new Error(`Yahoo chart HTTP ${r.status}`);
  const data = (await r.json()) as {
    chart?: { result?: Array<{ timestamp?: number[]; indicators?: { quote?: Array<{ close?: Array<number | null> }> }; meta?: { currency?: string } }> };
  };
  const chart = data.chart?.result?.[0];
  const ts = chart?.timestamp ?? [];
  const closes = chart?.indicators?.quote?.[0]?.close ?? [];
  let best: { t: number; c: number } | null = null;
  for (let i = 0; i < ts.length; i++) {
    const c = closes[i];
    const t = ts[i];
    if (typeof c === 'number' && t !== undefined && t * 1000 <= end) best = { t, c };
  }
  if (!best) throw new Error('no close in window');
  return {
    price: Math.round(best.c * 10_000) / 10_000,
    asOf: new Date(best.t * 1000).toISOString().slice(0, 10),
    currency: chart?.meta?.currency ?? 'EUR',
  };
}
