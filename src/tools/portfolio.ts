import { z } from 'zod';
import type { ServerContext } from '../context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, fail, guard } from './types.js';
import { scanForSecrets } from '../security.js';
import { RunnerAdapter, type RunnerTransaction } from '../adapters/runner.js';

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
};

const toTx = (args: Record<string, unknown>): RunnerTransaction => ({
  at: String(args.at),
  ticker: String(args.ticker),
  side: args.side as 'buy' | 'sell',
  quantity: Number(args.quantity),
  unitPrice: Number(args.unit_price),
  fees: (args.fees as number | undefined) ?? 0,
  note: String(args.note ?? ''),
});

export const getPortfolioTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_portfolio',
  config: {
    title: 'Get portfolio (runner)',
    description:
      'The structured read: current positions (quantity, PRU, latest quote, watchlist flag), the ' +
      'portfolio value history, and the raw ledger rows WITH their ids — edit_transaction targets a ' +
      'row by id. Prefer this over search_knowledge when you need exact numbers or a transaction id.',
    inputSchema: {},
  },
  handler: () =>
    guard(async () => {
      const runner = runnerOf(ctx);
      if (!runner) return fail('adapter_unavailable', 'Runner adapter is not configured');
      const data = await runner.fetchPortfolio();
      return ok({
        positions: data.positions ?? [],
        series: data.series ?? [],
        // The note field is the only free text on a ledger row — redact before it leaves (invariant #2).
        transactions: (data.transactions ?? []).map((t) => ({ ...t, note: scanForSecrets(t.note ?? '').clean })),
      });
    }),
});

export const recordTransactionTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'record_transaction',
  config: {
    title: 'Record portfolio transaction (runner)',
    description:
      'Append a buy/sell to the brain-runner investment ledger — the source of truth positions and ' +
      'P&L are derived from, so double-check the numbers with the user before recording. Additive ' +
      'only: a mistake is corrected with edit_transaction, never silently lost. The runner rejects ' +
      'unknown instruments (add them with upsert_instrument) and sells exceeding the held quantity.',
    inputSchema: txShape,
  },
  handler: (args) =>
    guard(async () => {
      const runner = runnerOf(ctx);
      if (!runner) return fail('adapter_unavailable', 'Runner adapter is not configured');
      const tx = toTx(args);
      await runner.recordTransaction(tx);
      return ok({ recorded: tx });
    }),
});

export const editTransactionTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'edit_transaction',
  config: {
    title: 'Edit portfolio transaction (runner)',
    description:
      'Rewrite an existing ledger row in place (all fields, not a patch — resend the unchanged ones). ' +
      'Mutating the ledger is destructive-ish, so it requires `confirm: true`. Find the row id with ' +
      'get_portfolio (its `transactions` carry ids).',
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

export const upsertInstrumentTool: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'upsert_instrument',
  config: {
    title: 'Add/update portfolio instrument (runner)',
    description:
      'Register an instrument in the brain-runner portfolio, or update an existing one in place ' +
      '(matched by ticker, ledger rows untouched). `watch: true` makes it a watchlist-only line — ' +
      'tracked and quoted, not held. Set `yahoo_symbol` so the quote poller prices it.',
    inputSchema: {
      ticker: z.string().min(1).max(16).describe('Short handle, unique per instrument (e.g. PSP5)'),
      name: z.string().min(1),
      isin: z.string().default(''),
      yahoo_symbol: z.string().default('').describe('Yahoo Finance symbol (e.g. PSP5.PA) — enables quote polling'),
      bucket: z.string().max(40).default('').describe('Free grouping label (e.g. US, Europe, Émergents)'),
      role: z.string().default('').describe('Free role label (e.g. "coeur US")'),
      watch: z.boolean().default(false).describe('true = watchlist-only (tracked, not held)'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const runner = runnerOf(ctx);
      if (!runner) return fail('adapter_unavailable', 'Runner adapter is not configured');
      const instrument = {
        ticker: String(args.ticker),
        name: String(args.name),
        isin: String(args.isin ?? ''),
        yahooSymbol: String(args.yahoo_symbol ?? ''),
        bucket: String(args.bucket ?? ''),
        role: String(args.role ?? ''),
        watch: args.watch === true,
      };
      await runner.upsertInstrument(instrument);
      return ok({ upserted: instrument });
    }),
});

export const portfolioTools: ToolFactory[] = [
  getPortfolioTool,
  recordTransactionTool,
  editTransactionTool,
  upsertInstrumentTool,
];
