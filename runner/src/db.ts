import Database from 'better-sqlite3';
import type { JobItem, JobResult, JobStatus } from './jobs/types.js';
import { emptyUsage } from './claude.js';
import type { ClaudeUsage } from './claude.js';

/** What one run cost: wall time plus the claude usage it metered. */
export type RunSpend = ClaudeUsage & { ms: number };

/**
 * The runner's SQLite store — portfolio ledger (instruments, transactions, daily quote
 * snapshots, investor profile) plus durable job run history (replacing the capped
 * jobs.json). Same posture as the brain's TopicStore: better-sqlite3 (sync, native —
 * `npm rebuild` on a Node major bump) and the schema inlined as a string because tsc
 * copies no non-TS files into dist.
 */

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id        TEXT PRIMARY KEY,
  label     TEXT NOT NULL,
  kind      TEXT NOT NULL DEFAULT '',
  currency  TEXT NOT NULL DEFAULT 'EUR',
  managed   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS instruments (
  ticker        TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  isin          TEXT NOT NULL DEFAULT '',
  yahoo_symbol  TEXT NOT NULL DEFAULT '',
  bucket        TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL DEFAULT '',
  watch         INTEGER NOT NULL DEFAULT 0,
  account       TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS transactions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  ticker      TEXT NOT NULL REFERENCES instruments(ticker),
  side        TEXT NOT NULL CHECK (side IN ('buy','sell')),
  quantity    REAL NOT NULL CHECK (quantity > 0),
  unit_price  REAL NOT NULL CHECK (unit_price >= 0),
  fees        REAL NOT NULL DEFAULT 0 CHECK (fees >= 0),
  note        TEXT NOT NULL DEFAULT '',
  internal    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS watch_notes (
  ticker           TEXT PRIMARY KEY REFERENCES instruments(ticker) ON DELETE CASCADE,
  introduced       TEXT NOT NULL,
  intro_price      REAL,
  thesis           TEXT NOT NULL DEFAULT '',
  entry_condition  TEXT NOT NULL DEFAULT '',
  review_by        TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'watching',
  log              TEXT NOT NULL DEFAULT '[]',
  confidence       TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS snapshots (
  date      TEXT NOT NULL,
  ticker    TEXT NOT NULL,
  price     REAL NOT NULL,
  currency  TEXT NOT NULL DEFAULT 'EUR',
  source    TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (date, ticker)
);
CREATE TABLE IF NOT EXISTS job_runs (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  job      TEXT NOT NULL,
  at       TEXT NOT NULL,
  ok       INTEGER NOT NULL,
  items    INTEGER NOT NULL DEFAULT 0,
  message  TEXT NOT NULL DEFAULT '',
  notes    TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_job_runs_job ON job_runs (job, id);
CREATE TABLE IF NOT EXISTS job_items (
  run_id  INTEGER NOT NULL REFERENCES job_runs (id),
  key     TEXT NOT NULL,
  ok      INTEGER NOT NULL,
  error   TEXT NOT NULL DEFAULT '',
  ms      INTEGER NOT NULL DEFAULT 0,
  tokens  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_job_items_run ON job_items (run_id);
CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
`;

/**
 * Neutral investor-profile defaults (seeded once; personalize on the dashboard portfolio
 * page). Anything strategy-specific — a diversification benchmark like a 50/50 US/Europe
 * `reference_allocation`, a tax wrapper in `fiscalite` — belongs to the USER's profile
 * JSON, never to the software: the audit prompt reads these fields conditionally.
 */
const DEFAULT_PROFILE = {
  currency: 'EUR',
  objectif: 'Faire croitre le capital sur le long terme.',
  // Optional per-bucket benchmark, e.g. {"US": 0.5, "Europe": 0.5}. Purely informative
  // when present — the audit reports drift as information, never as a rule to enforce.
  reference_allocation: null,
  allocation_policy:
    "libre — aucune regle d'allocation imposee. Si reference_allocation est renseignee, c'est un simple repere de " +
    'diversification a reporter comme information, jamais une contrainte.',
  risk_tolerance: 'moderee',
  horizon: 'long terme',
  fiscalite: '',
  strategie: '',
};
const DEFAULT_REDDIT_SUBS = ['vossous', 'vosfinances'];
const DEFAULT_NEWS_RSS = [
  'https://www.boursorama.com/rss/actualites/',
  'https://www.lesechos.fr/rss/rss_marches.xml',
];

/**
 * An envelope holding instruments — PEA, CTO, assurance vie, PER, crypto exchange… Generic on
 * purpose: `kind` is a free label, nothing in the code branches on it.
 *
 * Deliberately carries no "apports" field: net money in is Σ buys − Σ sells over the account's own
 * ledger, `internal` rows left out (a versement is buys, a withdrawal is sells, an arbitrage nets to
 * zero), so storing it would be a hand-maintained duplicate that goes stale at every statement.
 *
 * `managed` (gestion pilotée / robo) means the allocation is not yours — it bounds what may be
 * ADVISED (no line-by-line arbitrage: you cannot execute it), not what is computed. Positions and
 * PRU are derived exactly as anywhere else: a provider's relevé de situation carries every real
 * operation, and replaying it reproduces the stated PRM to the cent.
 */
export interface Account {
  id: string;
  label: string;
  kind: string;
  currency: string;
  /** 1 = gestion pilotée: no line-by-line arbitrage advice (the user cannot execute it). */
  managed: number;
}

export interface Instrument {
  ticker: string;
  name: string;
  isin: string;
  yahooSymbol: string;
  /** Free-form grouping label (e.g. "US", "Europe", "Tech") the profile's allocation notes may reference. */
  bucket: string;
  role: string;
  /** 1 = watchlist "piste" (never held), 0 = a real portfolio line. */
  watch: number;
  /** Owning `accounts.id`. Optional — omitted means unassigned, like the column's SQL default. */
  account?: string;
}

export interface Transaction {
  id: number;
  at: string; // YYYY-MM-DD
  ticker: string;
  side: 'buy' | 'sell';
  quantity: number;
  unitPrice: number;
  fees: number;
  note: string;
  /**
   * No money crossed the envelope: a management fee taken in units, a reinvested coupon or dividend,
   * an arbitrage leg. Quantity and PRU still move; net money in does not. Optional — omitted means
   * false, like the column's SQL default.
   */
  internal?: boolean;
}

/**
 * The audit's durable memory for one watchlist "piste" — thesis, entry condition and decision
 * deadline. Membership itself is the instrument's `watch` flag; this row only remembers WHY the
 * line is watched. Written through the /portfolio/instrument endpoint (the audit agent calls it as
 * upsert_instrument's `watch_note`), read back into portfolio.json as each position's `watch_note`.
 */
export interface WatchNote {
  ticker: string;
  introduced: string; // YYYY-MM-DD
  introPrice: number | null;
  thesis: string;
  entryCondition: string;
  /** YYYY-MM-DD decision deadline — past it, the audit must conclude enter/extend/drop. */
  reviewBy: string;
  status: string; // watching | entered | dropped
  log: Array<{ date: string; note: string }>;
  /** How well the thesis holds on the latest evidence: high | medium | low, '' = not rated yet. */
  confidence: string;
}

export interface Snapshot {
  date: string; // YYYY-MM-DD
  ticker: string;
  price: number;
  currency: string;
  source: string;
}

export interface RunRow {
  id: number;
  job: string;
  at: string;
  ok: boolean;
  items: number;
  message: string;
  notes: string[];
  ms: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

interface InstrumentRow {
  ticker: string;
  name: string;
  isin: string;
  yahoo_symbol: string;
  bucket: string;
  role: string;
  watch: number;
  account: string;
}
interface TxRow {
  id: number;
  at: string;
  ticker: string;
  side: string;
  quantity: number;
  unit_price: number;
  fees: number;
  note: string;
  internal: number;
}
interface WatchNoteRow {
  ticker: string;
  introduced: string;
  intro_price: number | null;
  thesis: string;
  entry_condition: string;
  review_by: string;
  status: string;
  log: string;
  confidence: string;
}
interface JobRunRow {
  id: number;
  job: string;
  at: string;
  ok: number;
  items: number;
  message: string;
  notes: string;
  ms: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
}

export class RunnerDb {
  private readonly db: Database.Database;

  constructor(file: string) {
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA_SQL);
    // Columns added after a table shipped: instruments predate accounts, runs predate telemetry.
    const addColumns = (table: string, defs: Record<string, string>): void => {
      const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      for (const [name, def] of Object.entries(defs)) {
        if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
      }
    };
    addColumns('instruments', { account: `TEXT NOT NULL DEFAULT ''` });
    addColumns('watch_notes', { confidence: `TEXT NOT NULL DEFAULT ''` });
    addColumns('transactions', { internal: 'INTEGER NOT NULL DEFAULT 0' });
    addColumns('job_runs', {
      ms: 'INTEGER NOT NULL DEFAULT 0',
      calls: 'INTEGER NOT NULL DEFAULT 0',
      turns: 'INTEGER NOT NULL DEFAULT 0',
      tokens_in: 'INTEGER NOT NULL DEFAULT 0',
      tokens_out: 'INTEGER NOT NULL DEFAULT 0',
      cost_usd: 'REAL NOT NULL DEFAULT 0',
    });
    const seed = this.db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    seed.run('profile', JSON.stringify(DEFAULT_PROFILE));
    seed.run('reddit_subs', JSON.stringify(DEFAULT_REDDIT_SUBS));
    seed.run('news_rss', JSON.stringify(DEFAULT_NEWS_RSS));
  }

  close(): void {
    this.db.close();
  }

  // --- portfolio -----------------------------------------------------------------------

  accounts(): Account[] {
    return this.db.prepare('SELECT * FROM accounts ORDER BY label').all() as Account[];
  }

  upsertAccount(a: Account): void {
    this.db
      .prepare(
        `INSERT INTO accounts (id, label, kind, currency, managed)
         VALUES (@id, @label, @kind, @currency, @managed)
         ON CONFLICT(id) DO UPDATE SET
           label=@label, kind=@kind, currency=@currency, managed=@managed`,
      )
      .run(a);
  }

  instruments(): Instrument[] {
    const rows = this.db.prepare('SELECT * FROM instruments ORDER BY ticker').all() as InstrumentRow[];
    return rows.map((r) => ({
      ticker: r.ticker,
      name: r.name,
      isin: r.isin,
      yahooSymbol: r.yahoo_symbol,
      bucket: r.bucket,
      role: r.role,
      watch: r.watch,
      account: r.account,
    }));
  }

  upsertInstrument(i: Instrument): void {
    this.db
      .prepare(
        `INSERT INTO instruments (ticker, name, isin, yahoo_symbol, bucket, role, watch, account)
         VALUES (@ticker, @name, @isin, @yahooSymbol, @bucket, @role, @watch, @account)
         ON CONFLICT(ticker) DO UPDATE SET
           name=@name, isin=@isin, yahoo_symbol=@yahooSymbol, bucket=@bucket, role=@role,
           watch=@watch, account=@account`,
      )
      .run({ ...i, account: i.account ?? '' });
  }

  transactions(): Transaction[] {
    const rows = this.db
      .prepare('SELECT * FROM transactions ORDER BY at, id')
      .all() as TxRow[];
    return rows.map((r) => ({
      id: r.id,
      at: r.at,
      ticker: r.ticker,
      side: r.side as 'buy' | 'sell',
      quantity: r.quantity,
      unitPrice: r.unit_price,
      fees: r.fees,
      note: r.note,
      internal: r.internal === 1,
    }));
  }

  /**
   * Run `fn` inside a SQLite transaction — anything it throws rolls the whole thing back. Used to
   * load a provider statement as one unit: a ledger half-written is worse than one not written.
   */
  transaction<T>(fn: () => T): () => T {
    return this.db.transaction(fn);
  }

  addTransaction(t: Omit<Transaction, 'id'>): number {
    const res = this.db
      .prepare(
        `INSERT INTO transactions (at, ticker, side, quantity, unit_price, fees, note, internal)
         VALUES (@at, @ticker, @side, @quantity, @unitPrice, @fees, @note, @internal)`,
      )
      .run({ ...t, internal: t.internal ? 1 : 0 });
    return Number(res.lastInsertRowid);
  }

  updateTransaction(t: Transaction): boolean {
    const res = this.db
      .prepare(
        `UPDATE transactions SET at=@at, ticker=@ticker, side=@side, quantity=@quantity,
           unit_price=@unitPrice, fees=@fees, note=@note, internal=@internal WHERE id=@id`,
      )
      .run({ ...t, internal: t.internal ? 1 : 0 });
    return res.changes > 0;
  }

  watchNotes(): WatchNote[] {
    const rows = this.db.prepare('SELECT * FROM watch_notes ORDER BY ticker').all() as WatchNoteRow[];
    return rows.map((r) => ({
      ticker: r.ticker,
      introduced: r.introduced,
      introPrice: r.intro_price,
      thesis: r.thesis,
      entryCondition: r.entry_condition,
      reviewBy: r.review_by,
      status: r.status,
      log: JSON.parse(r.log) as WatchNote['log'],
      confidence: r.confidence,
    }));
  }

  upsertWatchNote(n: WatchNote): void {
    this.db
      .prepare(
        `INSERT INTO watch_notes (ticker, introduced, intro_price, thesis, entry_condition, review_by, status, log, confidence)
         VALUES (@ticker, @introduced, @introPrice, @thesis, @entryCondition, @reviewBy, @status, @log, @confidence)
         ON CONFLICT(ticker) DO UPDATE SET
           introduced=@introduced, intro_price=@introPrice, thesis=@thesis,
           entry_condition=@entryCondition, review_by=@reviewBy, status=@status, log=@log, confidence=@confidence`,
      )
      .run({ ...n, log: JSON.stringify(n.log) });
  }

  /**
   * Stored quotes of the lines that have a quote symbol. A line without one is valued off its
   * ledger alone, so a row left behind for it (a symbol since cleared, or one the audit wrote back
   * when it still stored quotes) never counts — here, for every reader at once.
   */
  snapshots(): Snapshot[] {
    return this.db
      .prepare(
        `SELECT s.* FROM snapshots s JOIN instruments i ON i.ticker = s.ticker
         WHERE i.yahoo_symbol != '' ORDER BY s.date, s.ticker`,
      )
      .all() as Snapshot[];
  }

  upsertSnapshot(s: Snapshot): void {
    this.db
      .prepare(
        `INSERT INTO snapshots (date, ticker, price, currency, source)
         VALUES (@date, @ticker, @price, @currency, @source)
         ON CONFLICT(date, ticker) DO UPDATE SET price=@price, currency=@currency, source=@source`,
      )
      .run(s);
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  // --- job run history -----------------------------------------------------------------

  recordRun(job: string, at: string, result: JobResult, spent: RunSpend = { ms: 0, ...emptyUsage() }): void {
    this.db.transaction(() => {
      const { lastInsertRowid: runId } = this.db
        .prepare(
          `INSERT INTO job_runs (job, at, ok, items, message, notes, ms, calls, turns, tokens_in, tokens_out, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          job, at, result.ok ? 1 : 0, result.items, result.message ?? '', JSON.stringify(result.notes ?? []),
          Math.round(spent.ms), spent.calls, spent.turns, spent.tokensIn, spent.tokensOut, spent.costUsd,
        );
      const item = this.db.prepare('INSERT INTO job_items (run_id, key, ok, error, ms, tokens) VALUES (?, ?, ?, ?, ?, ?)');
      for (const i of result.itemLog ?? []) item.run(runId, i.key, i.ok ? 1 : 0, i.error ?? '', Math.round(i.ms), i.tokens);
    })();
  }

  /** Per-job totals of runs since `since` (ISO) — the dashboard's 30-day line. */
  spendSince(since: string): Record<string, RunSpend & { runs: number }> {
    const rows = this.db
      .prepare(
        `SELECT job, COUNT(*) AS runs, SUM(ms) AS ms, SUM(calls) AS calls, SUM(turns) AS turns,
                SUM(tokens_in) AS tokensIn, SUM(tokens_out) AS tokensOut, SUM(cost_usd) AS costUsd
         FROM job_runs WHERE at >= ? GROUP BY job`,
      )
      .all(since) as Array<RunSpend & { job: string; runs: number }>;
    return Object.fromEntries(rows.map(({ job, ...rest }) => [job, rest]));
  }

  /** Per-UTC-day totals of runs since `since` (ISO), oldest first — days without a run are absent. */
  spendByDay(since: string): Array<{ day: string; runs: number; ms: number; tokensIn: number; tokensOut: number; costUsd: number }> {
    return this.db
      .prepare(
        `SELECT substr(at, 1, 10) AS day, COUNT(*) AS runs, COALESCE(SUM(ms), 0) AS ms,
                COALESCE(SUM(tokens_in), 0) AS tokensIn, COALESCE(SUM(tokens_out), 0) AS tokensOut,
                COALESCE(SUM(cost_usd), 0) AS costUsd
         FROM job_runs WHERE at >= ? GROUP BY day ORDER BY day`,
      )
      .all(since) as Array<{ day: string; runs: number; ms: number; tokensIn: number; tokensOut: number; costUsd: number }>;
  }

  /** Per-item rows of one run, in processing order. */
  runItems(runId: number): JobItem[] {
    const rows = this.db
      .prepare('SELECT key, ok, error, ms, tokens FROM job_items WHERE run_id = ? ORDER BY rowid')
      .all(runId) as Array<{ key: string; ok: number; error: string; ms: number; tokens: number }>;
    return rows.map((r) => ({ key: r.key, ok: r.ok === 1, ms: r.ms, tokens: r.tokens, ...(r.error && { error: r.error }) }));
  }

  /** Newest-first run rows (dashboard history + produced-notes list). */
  latestRuns(limit = 100): RunRow[] {
    const rows = this.db
      .prepare('SELECT * FROM job_runs ORDER BY id DESC LIMIT ?')
      .all(limit) as JobRunRow[];
    return rows.map((r) => ({
      id: r.id,
      job: r.job,
      at: r.at,
      ok: r.ok === 1,
      items: r.items,
      message: r.message,
      notes: JSON.parse(r.notes) as string[],
      ms: r.ms,
      tokensIn: r.tokens_in,
      tokensOut: r.tokens_out,
      costUsd: r.cost_usd,
    }));
  }

  /** Seed the scheduler's in-memory status for one job from its persisted history. */
  jobStats(job: string): JobStatus {
    const totals = this.db
      .prepare('SELECT COALESCE(SUM(items), 0) AS total FROM job_runs WHERE job = ?')
      .get(job) as { total: number };
    const recent = this.db
      .prepare('SELECT * FROM job_runs WHERE job = ? ORDER BY id DESC LIMIT 50')
      .all(job) as JobRunRow[];
    let consecutiveFailures = 0;
    for (const r of recent) {
      if (r.ok === 1) break;
      consecutiveFailures++;
    }
    const last = recent[0];
    return {
      consecutiveFailures,
      totalItems: totals.total,
      ...(last && {
        lastRunAt: last.at,
        lastResult: {
          ok: last.ok === 1,
          items: last.items,
          ...(last.message && { message: last.message }),
          notes: JSON.parse(last.notes) as string[],
        },
      }),
    };
  }

  /**
   * One-time import of the legacy jobs.json status map — only when job_runs is empty.
   * Per job: one synthetic run per distinct note timestamp (preserves the notes list and
   * when each landed), a remainder row so totalItems survives, and N failed rows so the
   * trailing-failure count seeds correctly. The file itself is left in place.
   */
  importLegacyStatus(status: Record<string, JobStatus & { recentNotes?: Array<{ path: string; at: string }> }>): void {
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM job_runs').get() as { n: number };
    if (count.n > 0) return;
    const insert = this.db.prepare(
      'INSERT INTO job_runs (job, at, ok, items, message, notes) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const importAll = this.db.transaction(() => {
      for (const [job, s] of Object.entries(status)) {
        const byAt = new Map<string, string[]>();
        for (const n of s.recentNotes ?? []) {
          byAt.set(n.at, [...(byAt.get(n.at) ?? []), n.path]);
        }
        let imported = 0;
        for (const [at, paths] of [...byAt.entries()].sort()) {
          insert.run(job, at, 1, paths.length, 'imported from jobs.json', JSON.stringify(paths));
          imported += paths.length;
        }
        const remainder = (s.totalItems ?? 0) - imported;
        if (remainder > 0) {
          insert.run(job, s.lastRunAt ?? new Date().toISOString(), 1, remainder, 'imported totals from jobs.json', '[]');
        }
        for (let i = 0; i < (s.consecutiveFailures ?? 0); i++) {
          insert.run(job, s.lastRunAt ?? new Date().toISOString(), 0, 0, s.lastResult?.message ?? 'imported failure', '[]');
        }
      }
    });
    importAll();
  }
}
