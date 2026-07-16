import type { Job, JobResult } from './types.js';
import type { RunnerConfig } from '../config.js';
import type { RunnerDb } from '../db.js';
import { fetchYahooClose } from '../yahoo.js';

/**
 * Job #4: the deterministic quote poller — no Claude involved. Fetches the latest Yahoo
 * close for every instrument carrying a yahoo_symbol and upserts it into `snapshots`, so
 * the dashboard's Last price / Value / P&L stay populated between audit runs and the
 * daily audit agent starts from pre-collected quotes (portfolio.json's `quote` field).
 * Yahoo sometimes 403s the server IP — the audit agent remains the fallback collector,
 * and an all-fail run reports ok:false so the scheduler's alerting notices a block.
 *
 * Snapshot date = the close bar's own trading date (asOf), not "today": weekend runs
 * idempotently overwrite Friday's row instead of minting flat weekend chart points.
 */
export function quotesJob(cfg: RunnerConfig, db: RunnerDb, fetchImpl: typeof fetch = fetch): Job {
  return {
    id: 'quotes',
    description: `cours Yahoo → snapshots · every ~${cfg.QUOTES_INTERVAL_MINUTES} min`,
    intervalMinutes: cfg.QUOTES_INTERVAL_MINUTES,
    jitterMinutes: 10,
    async run(): Promise<JobResult> {
      const instruments = db.instruments().filter((i) => i.yahooSymbol);
      if (instruments.length === 0) {
        return { ok: true, items: 0, message: 'dormant — no instruments with a yahoo_symbol' };
      }
      const today = new Date().toISOString().slice(0, 10);
      let items = 0;
      const errors: string[] = [];
      // ponytail: sequential on purpose — gentler on Yahoo, and portfolios are tiny.
      for (const i of instruments) {
        try {
          const q = await fetchYahooClose(i.yahooSymbol, today, fetchImpl);
          db.upsertSnapshot({ date: q.asOf, ticker: i.ticker, price: q.price, currency: q.currency, source: 'yahoo' });
          items++;
        } catch (e) {
          errors.push(`${i.ticker}: ${(e as Error).message}`);
        }
      }
      return {
        ok: items > 0 || errors.length === 0,
        items,
        ...(errors.length > 0 && {
          message: `${errors.length}/${instruments.length} quotes failed — ${errors.join('; ')}`,
        }),
      };
    },
  };
}
