import { z } from 'zod';
import type { HealthStatus, KnowledgeHit, Searchable } from './types.js';
import type { FetchLike } from './obsidian.js';

/**
 * Per-source slice of a topic record for runner routing. The runner exposes exactly one dataset
 * (the investment portfolio), so the slice carries no options yet — `sources: { runner: {} }` on a
 * topic IS the route.
 */
export const runnerRouteSchema = z.object({}).strict();

export interface RunnerAdapterOptions {
  baseUrl: string;
  fetchImpl?: FetchLike;
}

/** One line of the runner's /portfolio.json (composed by runner/src/portfolio.ts). */
interface RunnerPosition {
  ticker: string;
  name: string;
  isin?: string;
  role?: string;
  bucket?: string;
  detenu: boolean;
  quantite: number | null;
  pru: number | null;
  quote: { price: number; currency: string; as_of: string; source: string } | null;
}

/** A ledger row as returned by the runner (ids included — `editTransaction` targets one). */
export interface RunnerLedgerRow {
  id: number;
  at: string;
  ticker: string;
  side: 'buy' | 'sell';
  quantity: number;
  unitPrice: number;
  fees: number;
  note: string;
}

export interface RunnerPortfolio {
  positions?: RunnerPosition[];
  series?: { date: string; total: number }[];
  transactions?: RunnerLedgerRow[];
}

/** A ledger row for the write tier — field names mirror the runner's TxBody schema. */
export interface RunnerTransaction {
  /** Trade date, YYYY-MM-DD. */
  at: string;
  ticker: string;
  side: 'buy' | 'sell';
  quantity: number;
  unitPrice: number;
  fees?: number;
  note?: string;
}

/** An instrument for the write tier — mirrors the runner's InstrumentBody schema. */
export interface RunnerInstrument {
  ticker: string;
  name: string;
  isin?: string;
  yahooSymbol?: string;
  bucket?: string;
  role?: string;
  /** true = watchlist-only line (tracked and quoted, not held). */
  watch?: boolean;
}

const fmt = (n: number): string => n.toFixed(2);

/**
 * brain-runner REST adapter — gather over the runner's investment ledger (`GET /portfolio.json`:
 * derived positions/PRU/latest quotes plus the portfolio value history) plus a bounded
 * **ledger-write** tier (record/edit transactions, upsert instruments — exposed via the
 * source-specific portfolio tools, mirroring the tag-write philosophy: additive/correctable ops
 * only, deliberately NO delete and no settings writes, so worst case is a wrong row you can edit
 * back). The runner re-validates every write (unknown instrument, oversell, date format), so a bad
 * call fails loudly instead of corrupting the ledger.
 *
 * `external: false` is deliberate: the runner is a first-party service in the same compose stack —
 * the ledger *originates* there — so it has the same trust standing as the vault. The fail-safe
 * default (external) would block a `high`-sensitivity finance topic from routing to the very
 * source that holds its data.
 */
export class RunnerAdapter implements Searchable {
  readonly id = 'runner';
  readonly external = false;
  readonly routeSchema = runnerRouteSchema;

  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: RunnerAdapterOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.fetchImpl =
      opts.fetchImpl ??
      ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<Response>);
  }

  private async request(path: string): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${path}`, {});
  }

  /** POST JSON; surfaces the runner's `{error}` message on failure (oversell, unknown ticker, …). */
  private async post(path: string, body: unknown): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data.error) detail = data.error;
      } catch {
        /* non-JSON error body — keep the bare status */
      }
      throw new Error(detail);
    }
  }

  // ── Ledger-write tier (add/edit only — no delete path exists) ─────────────────
  async recordTransaction(tx: RunnerTransaction): Promise<void> {
    await this.post('/portfolio/tx', tx);
  }

  async editTransaction(id: number, tx: RunnerTransaction): Promise<void> {
    await this.post(`/portfolio/tx/${id}`, tx);
  }

  async upsertInstrument(instrument: RunnerInstrument): Promise<void> {
    await this.post('/portfolio/instrument', instrument);
  }

  async healthcheck(): Promise<HealthStatus> {
    try {
      const res = await this.request('/portfolio.json');
      return res.ok ? { ok: true } : { ok: false, detail: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }

  /**
   * Routed search over the portfolio. The dataset is a handful of lines, so any query routed here
   * gets the whole picture: a total-value summary plus one hit per instrument, with lines whose
   * ticker/name/ISIN/bucket/role match the query ranked first (held before watchlist otherwise).
   * An empty query simply lists the portfolio — same convention as Paperless route browsing.
   */
  /** The raw portfolio JSON (positions, value series, ledger rows) — `get_portfolio`'s data. */
  async fetchPortfolio(): Promise<RunnerPortfolio> {
    const res = await this.request('/portfolio.json');
    if (!res.ok) throw new Error(`runner portfolio fetch failed (${res.status})`);
    return (await res.json()) as RunnerPortfolio;
  }

  async search(query: string, route: unknown, limit: number): Promise<KnowledgeHit[]> {
    runnerRouteSchema.parse(route ?? {});
    const data = await this.fetchPortfolio();
    const positions = data.positions ?? [];
    const tokens = String(query ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const hits = positions.map((p) => this.toHit(p, tokens));
    const last = (data.series ?? []).at(-1);
    if (last) {
      const held = positions.filter((p) => p.detenu).length;
      hits.push({
        source: this.id,
        title: 'Portfolio — total value',
        excerpt: `${fmt(last.total)} as of ${last.date} · ${held} held / ${positions.length} tracked`,
        uri: `${this.baseUrl}/portfolio`,
        score: 0.8,
        meta: { date: last.date, total: last.total, held, tracked: positions.length },
      });
    }
    return hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, limit);
  }

  private toHit(p: RunnerPosition, tokens: string[]): KnowledgeHit {
    const hay = `${p.ticker} ${p.name} ${p.isin ?? ''} ${p.bucket ?? ''} ${p.role ?? ''}`.toLowerCase();
    const matched = tokens.some((t) => hay.includes(t));
    const q = p.quote;
    const parts: string[] = [];
    if (p.detenu && p.quantite !== null) {
      parts.push(`held ${p.quantite}`);
      if (p.pru !== null) parts.push(`PRU ${fmt(p.pru)}`);
      if (q) {
        parts.push(`last ${fmt(q.price)} ${q.currency} (${q.as_of})`);
        parts.push(`value ${fmt(p.quantite * q.price)}`);
        if (p.pru !== null && p.pru > 0) {
          const pct = (q.price / p.pru - 1) * 100;
          parts.push(`P&L ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`);
        }
      }
    } else {
      parts.push('watchlist (not held)');
      if (q) parts.push(`last ${fmt(q.price)} ${q.currency} (${q.as_of})`);
    }
    return {
      source: this.id,
      title: `${p.ticker} — ${p.name}`,
      excerpt: parts.join(' · '),
      uri: `${this.baseUrl}/portfolio#${encodeURIComponent(p.ticker)}`,
      score: matched ? 0.95 : p.detenu ? 0.6 : 0.3,
      meta: {
        ticker: p.ticker,
        isin: p.isin,
        bucket: p.bucket,
        role: p.role,
        detenu: p.detenu,
        quantity: p.quantite,
        pru: p.pru,
        quote: q ?? undefined,
      },
    };
  }
}
