import { z } from 'zod';
import type { HealthStatus, KnowledgeHit, Probeable, Searchable } from './types.js';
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
  /** Owning envelope id (see `RunnerAccount`); '' when unassigned. */
  account?: string;
  detenu: boolean;
  quantite: number | null;
  pru: number | null;
  quote: { price: number; currency: string; as_of: string; source: string } | null;
  /** The audit's watchlist memory on a `detenu: false` line — why it is watched and until when. */
  watch_note?: {
    introduced: string;
    intro_price: number | null;
    thesis: string;
    entry_condition: string;
    review_by: string;
    status: string;
    log: { date: string; note: string }[];
  } | null;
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

/**
 * An envelope (PEA, CTO, assurance vie, PER, …) with its own totals. `invested` is net money in,
 * derived from the ledger (Σ buys − Σ sells), so `pnl` counts the fees taken since inception and
 * legitimately differs from the sum of the lines' latent P&L. `managed` (gestion pilotée) is an
 * advice constraint, not a data one: the numbers are derived exactly as anywhere else.
 */
export interface RunnerAccount {
  id: string;
  label: string;
  kind?: string;
  currency?: string;
  managed?: boolean;
  value: number;
  invested: number;
  pnl: number | null;
  pnl_pct: number | null;
}

export interface RunnerPortfolio {
  accounts?: RunnerAccount[];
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

/**
 * An instrument for the write tier — mirrors the runner's InstrumentBody schema. Everything but the
 * ticker is optional because the runner MERGES: an omitted field keeps its stored value, so a
 * one-field edit can't silently blank the rest. `name` is required only for a new instrument.
 */
export interface RunnerInstrument {
  ticker: string;
  name?: string;
  isin?: string;
  yahooSymbol?: string;
  bucket?: string;
  role?: string;
  /** true = watchlist-only line (tracked and quoted, not held). */
  watch?: boolean;
  /** Owning account id — the runner rejects one that doesn't exist. */
  account?: string;
  /** Watchlist memory (why this line is watched, until when) — replaces the stored note wholesale. */
  watchNote?: {
    introduced?: string;
    introPrice?: number | null;
    thesis?: string;
    entryCondition?: string;
    reviewBy?: string;
    status?: string;
    log?: { date: string; note: string }[];
  };
}

/** A candidate listing for an ISIN — `symbol` is what `upsert_instrument.yahoo_symbol` wants. */
export interface RunnerListing {
  symbol: string;
  name: string;
  exchange: string;
  type: string;
}

/** An envelope for the write tier — mirrors the runner's AccountBody schema. */
export interface RunnerAccountInput {
  id: string;
  label: string;
  kind?: string;
  currency?: string;
  managed?: boolean;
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
export class RunnerAdapter implements Searchable, Probeable {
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

  /** All-or-nothing batch — the runner validates every row and rolls back on the first bad one. */
  async recordTransactions(transactions: RunnerTransaction[]): Promise<void> {
    await this.post('/portfolio/tx', { transactions });
  }

  async editTransaction(id: number, tx: RunnerTransaction): Promise<void> {
    await this.post(`/portfolio/tx/${id}`, tx);
  }

  async upsertInstrument(instrument: RunnerInstrument): Promise<void> {
    await this.post('/portfolio/instrument', instrument);
  }

  async upsertAccount(account: RunnerAccountInput): Promise<void> {
    await this.post('/portfolio/account', account);
  }

  /**
   * ISIN → candidate listings (Yahoo search, then the Boursorama/Morningstar standby). Read-only:
   * the one step of registering an instrument that needs an external index — a `0P…F` symbol is not
   * guessable, and without it the quote poller skips the line entirely.
   */
  async lookupIsin(isin: string): Promise<RunnerListing[]> {
    const res = await this.request(`/portfolio/lookup?isin=${encodeURIComponent(isin)}`);
    const data = (await res.json().catch(() => ({}))) as { results?: RunnerListing[]; error?: string };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data.results ?? [];
  }

  async healthcheck(): Promise<HealthStatus> {
    try {
      const res = await this.request('/portfolio.json');
      return res.ok ? { ok: true } : { ok: false, detail: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }

  /** Status-page probe: /status.json is the runner's cheap, credential-free overview. */
  async probe(): Promise<HealthStatus> {
    try {
      const res = await this.request('/status.json');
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

    const accounts = data.accounts ?? [];
    const labels = new Map(accounts.map((a) => [a.id, a.label]));
    const hits = positions.map((p) => this.toHit(p, labels.get(p.account ?? '') ?? '', tokens));
    // One hit per envelope: how each account is doing is a first-class question here.
    for (const a of accounts) {
      const hay = `${a.label} ${a.kind ?? ''} ${a.id}`.toLowerCase();
      const parts = [`value ${fmt(a.value)}`];
      if (a.invested > 0) parts.push(`invested ${fmt(a.invested)}`);
      if (a.pnl !== null) {
        parts.push(`P&L ${a.pnl >= 0 ? '+' : ''}${fmt(a.pnl)}${a.pnl_pct !== null ? ` (${a.pnl_pct >= 0 ? '+' : ''}${a.pnl_pct.toFixed(1)}%)` : ''}`);
      }
      if (a.managed) parts.push('gestion pilotée — allocation not user-chosen');
      hits.push({
        source: this.id,
        title: `Account — ${a.label}`,
        excerpt: parts.join(' · '),
        uri: `${this.baseUrl}/portfolio?account=${encodeURIComponent(a.id)}`,
        score: tokens.some((t) => hay.includes(t)) ? 0.97 : 0.7,
        meta: { account: a.id, kind: a.kind, managed: a.managed === true, value: a.value, invested: a.invested, pnl: a.pnl },
      });
    }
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

  private toHit(p: RunnerPosition, accountLabel: string, tokens: string[]): KnowledgeHit {
    const hay = `${p.ticker} ${p.name} ${p.isin ?? ''} ${p.bucket ?? ''} ${p.role ?? ''} ${accountLabel}`.toLowerCase();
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
    if (accountLabel) parts.push(accountLabel);
    return {
      source: this.id,
      title: `${p.ticker} — ${p.name}`,
      excerpt: parts.join(' · '),
      uri: `${this.baseUrl}/portfolio#${encodeURIComponent(p.ticker)}`,
      score: matched ? 0.95 : p.detenu ? 0.6 : 0.3,
      meta: {
        ticker: p.ticker,
        isin: p.isin,
        account: p.account,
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
