import { z } from 'zod';
import type { ServerContext } from '../../brain/context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, fail, guard } from './types.js';
import { redact } from '../../brain/gates.js';
import { RunnerAdapter, type RunnerInstrument, type RunnerTransaction } from '../../brain/adapters/runner.js';

/**
 * Source-specific portfolio tools — the runner's bounded **ledger-write** tier: record and edit
 * transactions, upsert instruments. Deliberately NO delete and no settings/profile writes (worst
 * case is a wrong row you can edit back — never silent data loss). Uses the same sanctioned
 * `instanceof` exception as `search_photos`/`get_document`: these are runner-specific endpoints,
 * not routing logic. On a managed connection the scoped registry drops the adapter unless an
 * in-scope topic routes it, so every tool here refuses before touching the network.
 *
 * The runner re-validates each write (unknown instrument, oversell — the edit variant excludes the
 * edited row from the held-check — and date format); its error message is surfaced verbatim.
 */

function runnerOf(ctx: ServerContext): RunnerAdapter | null {
  const adapter = ctx.registry.get('runner');
  return adapter instanceof RunnerAdapter ? adapter : null;
}

/** Ledger background, returned by get_portfolio so the write-tool descriptions stay short. */
const LEDGER_CONVENTIONS = [
  'The ledger (buy/sell rows) is the source of truth: positions and PRU are derived from it. Double-check numbers with the user before writing.',
  'Instruments are filed under accounts (envelopes: PEA, CTO, AV, PER…) so each one tracks its own value, net invested and P&L.',
  'An account stores no apports figure: net invested = Σ buys − Σ sells over its ledger (a versement is buys, a withdrawal is sells, an arbitrage nets to zero).',
  'Set `internal: true` on a row where no money crossed the envelope: a management fee taken in units (a sell), a reinvested coupon or dividend (a buy), an arbitrage leg. It still moves quantity and PRU but not net invested. With those rows flagged, net invested equals the provider\'s "versements" figure — check it against the statement after an import. Unflagged, a fee reads as a withdrawal and a coupon as a deposit.',
  'Account P&L (value − net invested, so it bears the fees) and the sum of its lines\' latent P&L answer different questions; a gap is expected.',
  'managed: true = gestion pilotée: the allocation is not the user\'s, so do not advise line-by-line arbitrages they cannot execute. It changes nothing in how positions/PRU are derived.',
  'The same fund in two envelopes = two tickers (e.g. PEA:PSP5 / AV:PSP5).',
  'Quotes degrade in three steps: Yahoo ISIN search, then Boursorama (Morningstar 0P…F symbol), then the unit price of the line\'s latest ledger row (source: ledger). Between a stored quote and a ledger row the most recent date wins. A line registered with an empty yahoo_symbol is valued off its ledger rows alone: clear the symbol of a line whose feed has gone stale.',
  'lookup_instrument resolves an ISIN to listings (Euronext Paris first); pass the chosen symbol as yahoo_symbol to upsert_instrument. An empty result means no source carries it.',
  'upsert_instrument is a partial update (omitted fields keep their value) except watch_note, which replaces the stored note wholesale: read it back here and resend it whole.',
  'record_transaction with a `transactions` array is all-or-nothing. The runner rejects unknown instruments and sells exceeding the held quantity. Mistakes are fixed with edit_transaction (confirm: true), never deleted.',
].join('\n');

const txShape = {
  at: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
    .describe('Trade date, YYYY-MM-DD'),
  ticker: z.string().min(1).describe('Instrument ticker as registered (e.g. PSP5) — add it with upsert_instrument first'),
  side: z.enum(['buy', 'sell']),
  quantity: z.number().positive(),
  unit_price: z.number().nonnegative().describe('Price per unit actually paid/received'),
  fees: z.number().nonnegative().default(0),
  note: z.string().default('').describe('Free-form context, e.g. "DCA July"'),
  internal: z
    .boolean()
    .optional()
    .describe('true = no money crossed the envelope (fee taken in units, reinvested coupon, arbitrage leg). Omitted: false on a new row, unchanged on an edit'),
};

const toTx = (args: Record<string, unknown>): RunnerTransaction => ({
  at: String(args.at),
  ticker: String(args.ticker),
  side: args.side as 'buy' | 'sell',
  quantity: Number(args.quantity),
  unitPrice: Number(args.unit_price),
  fees: (args.fees as number | undefined) ?? 0,
  note: String(args.note ?? ''),
  ...(args.internal !== undefined && { internal: args.internal === true }),
});

export const getPortfolioTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_portfolio',
  available: runnerOf(ctx) !== null,
  config: {
    title: 'Get portfolio (runner)',
    description:
      'The structured read: accounts (envelopes) with value/P&L, positions (quantity, PRU, latest quote, ' +
      'account, watchlist flag), value history, and the raw ledger rows WITH their ids (edit_transaction ' +
      'targets a row by id). Prefer it over search_knowledge for exact numbers. Its `conventions` field ' +
      'explains the ledger rules.',
    inputSchema: {},
  },
  handler: () =>
    guard(async () => {
      const runner = runnerOf(ctx);
      if (!runner) return fail('adapter_unavailable', 'Runner adapter is not configured');
      const data = await runner.fetchPortfolio();
      return ok({
        conventions: LEDGER_CONVENTIONS,
        accounts: data.accounts ?? [],
        // watch_note is agent-written free text (thesis, entry condition, log) — same redaction
        // as the ledger note below (invariant #2).
        positions: (data.positions ?? []).map((p) =>
          p.watch_note
            ? {
                ...p,
                watch_note: {
                  ...p.watch_note,
                  thesis: redact(p.watch_note.thesis),
                  entry_condition: redact(p.watch_note.entry_condition),
                  log: p.watch_note.log.map((l) => ({ ...l, note: redact(l.note) })),
                },
              }
            : p,
        ),
        series: data.series ?? [],
        // The note field is the only free text on a ledger row — redact before it leaves (invariant #2).
        transactions: (data.transactions ?? []).map((t) => ({ ...t, note: redact(t.note ?? '') })),
      });
    }),
});

export const recordTransactionTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'record_transaction',
  available: runnerOf(ctx) !== null,
  config: {
    title: 'Record portfolio transaction(s) (runner)',
    description:
      'Append buy/sell rows to the brain-runner investment ledger. Pass top-level fields for one row, ' +
      'or `transactions: [...]` for a whole statement (all-or-nothing). Additive only; fix mistakes with ' +
      'edit_transaction. Call get_portfolio first; its `conventions` field explains the ledger.',
    inputSchema: {
      ...Object.fromEntries(Object.entries(txShape).map(([k, v]) => [k, v.optional()])),
      transactions: z
        .array(z.object(txShape))
        .optional()
        .describe('Batch of rows — use INSTEAD of the top-level fields, e.g. every operation on a statement'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const runner = runnerOf(ctx);
      if (!runner) return fail('adapter_unavailable', 'Runner adapter is not configured');
      const batch = args.transactions as Array<Record<string, unknown>> | undefined;
      if (batch?.length) {
        const rows = batch.map(toTx);
        await runner.recordTransactions(rows);
        return ok({ recorded: rows.length, transactions: rows });
      }
      if (!args.at || !args.ticker || !args.side || args.quantity === undefined || args.unit_price === undefined) {
        return fail('invalid_input', 'Provide at/ticker/side/quantity/unit_price, or a `transactions` array');
      }
      const tx = toTx(args);
      await runner.recordTransaction(tx);
      return ok({ recorded: tx });
    }),
});

export const editTransactionTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'edit_transaction',
  available: runnerOf(ctx) !== null,
  config: {
    title: 'Edit portfolio transaction (runner)',
    description:
      'Rewrite an existing ledger row in place (all fields, not a patch — only `internal` keeps its ' +
      'value when omitted). Requires `confirm: true`. ' +
      'Row ids come from get_portfolio `transactions`.',
    inputSchema: {
      id: z.number().int().positive().describe('Ledger row id to rewrite'),
      ...txShape,
      confirm: z.boolean().default(false).describe('Must be true to mutate an existing row'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const runner = runnerOf(ctx);
      if (!runner) return fail('adapter_unavailable', 'Runner adapter is not configured');
      if (args.confirm !== true) {
        return fail('confirmation_required', 'edit_transaction requires confirm: true');
      }
      const id = Number(args.id);
      const tx = toTx(args);
      await runner.editTransaction(id, tx);
      return ok({ updated: { id, ...tx } });
    }),
});

/** snake_case tool input → the runner's camelCase watchNote body. */
const toWatchNote = (raw: unknown): NonNullable<RunnerInstrument['watchNote']> => {
  const n = raw as Record<string, unknown>;
  return {
    ...(n.introduced !== undefined && { introduced: String(n.introduced) }),
    ...(n.intro_price !== undefined && { introPrice: n.intro_price === null ? null : Number(n.intro_price) }),
    ...(n.thesis !== undefined && { thesis: String(n.thesis) }),
    ...(n.entry_condition !== undefined && { entryCondition: String(n.entry_condition) }),
    ...(n.review_by !== undefined && { reviewBy: String(n.review_by) }),
    ...(n.status !== undefined && { status: String(n.status) }),
    ...(n.log !== undefined && { log: n.log as { date: string; note: string }[] }),
    ...(n.confidence !== undefined && { confidence: String(n.confidence) }),
  };
};

export const upsertInstrumentTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'upsert_instrument',
  available: runnerOf(ctx) !== null,
  config: {
    title: 'Add/update portfolio instrument (runner)',
    description:
      'Register or update an instrument by ticker (partial update: omitted fields keep their value; ' +
      '`name` required only when creating; ledger rows untouched). `watch: true` = watchlist-only. ' +
      '`account` must already exist (upsert_account). `watch_note` replaces wholesale: resend it whole. ' +
      'Call get_portfolio first; its `conventions` field explains the ledger.',
    inputSchema: {
      ticker: z.string().min(1).max(16).describe('Short handle, unique per instrument (e.g. PSP5). Same fund in two envelopes = two tickers, e.g. PEA:PSP5 / AV:PSP5'),
      name: z.string().min(1).optional().describe('Required for a new instrument; omit to keep the current one'),
      isin: z.string().optional(),
      yahoo_symbol: z.string().optional().describe('Yahoo Finance symbol (e.g. PSP5.PA, or a 0P…F fund) — enables quote polling'),
      bucket: z.string().max(40).optional().describe('Free grouping label (e.g. US, Europe, Émergents)'),
      role: z.string().optional().describe('Free role label (e.g. "coeur US")'),
      watch: z.boolean().optional().describe('true = watchlist-only (tracked, not held)'),
      account: z.string().optional().describe('Owning account id (see get_portfolio.accounts) — must already exist'),
      watch_note: z
        .object({
          introduced: z.string().optional().describe('YYYY-MM-DD the piste was first tracked'),
          intro_price: z.number().nullable().optional().describe('Price on that day — the baseline the thesis is judged against'),
          thesis: z.string().optional().describe('Why this line is worth watching, in a sentence or two'),
          entry_condition: z.string().optional().describe('Concrete, verifiable trigger for entering (price level, dated catalyst, fact to confirm)'),
          review_by: z.string().optional().describe('YYYY-MM-DD decision deadline — past it, conclude enter/extend/drop'),
          status: z.string().optional().describe('watching | entered | dropped'),
          log: z
            .array(z.object({ date: z.string(), note: z.string() }))
            .optional()
            .describe('Dated one-liners, newest last — resend the existing ones plus yours (oldest are dropped past 50)'),
          confidence: z
            .enum(['high', 'medium', 'low'])
            .optional()
            .describe('How well the thesis holds on the latest evidence — shown on the piste card'),
        })
        .optional()
        .describe('Watchlist memory for a `watch: true` line. Replaces the stored note wholesale — resend it whole, do not send only your change'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const runner = runnerOf(ctx);
      if (!runner) return fail('adapter_unavailable', 'Runner adapter is not configured');
      // Only forward what the caller actually set — undefined means "keep", and the runner merges.
      const instrument = {
        ticker: String(args.ticker),
        ...(args.name !== undefined && { name: String(args.name) }),
        ...(args.isin !== undefined && { isin: String(args.isin) }),
        ...(args.yahoo_symbol !== undefined && { yahooSymbol: String(args.yahoo_symbol) }),
        ...(args.bucket !== undefined && { bucket: String(args.bucket) }),
        ...(args.role !== undefined && { role: String(args.role) }),
        ...(args.watch !== undefined && { watch: args.watch === true }),
        ...(args.account !== undefined && { account: String(args.account) }),
        ...(args.watch_note !== undefined && { watchNote: toWatchNote(args.watch_note) }),
      };
      await runner.upsertInstrument(instrument);
      return ok({ upserted: instrument });
    }),
});

export const lookupInstrumentTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'lookup_instrument',
  available: runnerOf(ctx) !== null,
  config: {
    title: 'Resolve an ISIN to a quotable symbol (runner)',
    description:
      'Resolve an ISIN to candidate listings (read-only). Call it before upsert_instrument and pass the ' +
      'chosen `symbol` as `yahoo_symbol`. An empty result means no source carries it. See ' +
      'get_portfolio `conventions`.',
    inputSchema: {
      isin: z
        .string()
        .regex(/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/i, 'must be a 12-character ISIN, e.g. FR0011871128')
        .describe('ISIN to resolve, e.g. IE00B4L5Y983'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const runner = runnerOf(ctx);
      if (!runner) return fail('adapter_unavailable', 'Runner adapter is not configured');
      const isin = String(args.isin).toUpperCase();
      try {
        return ok({ isin, results: await runner.lookupIsin(isin) });
      } catch (e) {
        // Not-found and upstream-blocked are both "no symbol today" — the caller can still register
        // the instrument without one, so this is a soft outcome rather than a failed call.
        return ok({ isin, results: [], note: (e as Error).message });
      }
    }),
});

export const upsertAccountTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'upsert_account',
  available: runnerOf(ctx) !== null,
  config: {
    title: 'Add/update portfolio account (runner)',
    description:
      'Create or update an investment envelope (PEA, CTO, AV, PER…) by `id`; instruments and ledger ' +
      'rows are untouched. No apports field: net invested is derived from the ledger. `managed: true` = ' +
      'gestion pilotée. Call get_portfolio first; its `conventions` field explains the ledger.',
    inputSchema: {
      id: z
        .string()
        .min(1)
        .max(32)
        .regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase kebab-case, e.g. per-insurer')
        .describe('Stable handle, unique per account (e.g. pea-main, per-insurer)'),
      label: z.string().min(1).describe('Display name, e.g. "Insurer Retirement PER"'),
      kind: z.string().max(24).default('').describe('Free label: pea, cto, av, per, crypto…'),
      currency: z.string().max(8).default('EUR'),
      managed: z.boolean().default(false).describe('true = gestion pilotée (no line-by-line arbitrage advice)'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const runner = runnerOf(ctx);
      if (!runner) return fail('adapter_unavailable', 'Runner adapter is not configured');
      const account = {
        id: String(args.id),
        label: String(args.label),
        kind: String(args.kind ?? ''),
        currency: String(args.currency ?? 'EUR'),
        managed: args.managed === true,
      };
      await runner.upsertAccount(account);
      return ok({ upserted: account });
    }),
});

export const portfolioTools: ToolFactory[] = [
  getPortfolioTool,
  lookupInstrumentTool,
  recordTransactionTool,
  editTransactionTool,
  upsertInstrumentTool,
  upsertAccountTool,
];
