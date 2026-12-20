import path from 'node:path';
import { promises as fs } from 'node:fs';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { log } from './log.js';
import type { RunnerConfig } from './config.js';
import type { ClaudeAuth } from './claude.js';
import type { JobScheduler } from './scheduler.js';
import { IgLoginSession, checkSession } from './ig.js';
import type { RunnerDb } from './db.js';
import { accountViews, composePortfolioJson, derivePositions, investedSeries, positionViews, valueSeries } from './portfolio.js';
import { fetchYahooClose } from './yahoo.js';

/**
 * The runner's HTTP API — JSON and POST routes only; the web app's screens (Jobs, Portfolio) render
 * them behind the web container's /ui/runner proxy. Both sign-ins are guided pipelines: Claude via
 * PKCE (the user pastes the one code Anthropic displays), Instagram via a login proxied to instagrapi
 * (2FA/challenge codes round-trip). Credentials are never logged, never echoed, never stored — only
 * the resulting token / session.json persist, on the /state volume.
 */

/** Claude account state as /status.json shows it — never the token itself. */
function claudeState(token: Awaited<ReturnType<ClaudeAuth['load']>>) {
  if (!token) return { signedIn: false, obtainedAt: '', hasRefresh: false, expired: false, daysLeft: null as number | null };
  return {
    signedIn: true,
    obtainedAt: token.obtainedAt,
    hasRefresh: Boolean(token.refreshToken),
    // A stored token is not a working one: past expiry the run depends on the refresh
    // succeeding, and when that fails every job reports "Not signed in" while this card
    // still said "Signed in". Surface it instead of claiming health we haven't verified.
    expired: token.expiresAt !== undefined && token.expiresAt < Date.now(),
    daysLeft: token.expiresAt !== undefined ? Math.floor((token.expiresAt - Date.now()) / 86_400_000) : null,
  };
}

/** The only folders under STATE_DIR the dry-run viewer may read: what the manual dry-run jobs write. */
const DRY_DIRS = ['persona-review-dry', 'consolidate-dry', 'veille-link-dry', 'people-ingest-dry'];
/** Flat file names only: no separator, no leading dot, ends in .md. */
const DRY_FILE = /^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,200}\.md$/;
const DRY_MAX_BYTES = 512 * 1024;

export function buildDashboard(
  cfg: RunnerConfig,
  auth: ClaudeAuth,
  scheduler: JobScheduler,
  db: RunnerDb,
  lookupFetch: typeof fetch = fetch,
  /** The job behind a veille card's "Réimporter" button (./jobs/veille-reingest.ts). */
  reingest?: { id: string; request(notePath: string): void },
): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  // No auth of its own: the runner publishes no port — the only way in is the web container's
  // /ui/runner/ proxy, which requires an unscoped OIDC session and the action header on writes (web/server/).
  const isSecure = (req: Request): boolean =>
    req.secure || req.headers['x-forwarded-proto'] === 'https';

  // Credential-accepting endpoints refuse plain HTTP unless explicitly overridden:
  // front the dashboard with the NPM/TLS proxy (same posture as /mcp).
  const requireTls = (req: Request, res: Response, next: NextFunction): void => {
    if (isSecure(req) || cfg.ALLOW_INSECURE_AUTH) return next();
    res.status(403).json({
      error: 'Credentials over plain HTTP refused. Front brain-mcp with TLS (NPM) or set ALLOW_INSECURE_AUTH=true for first-boot LAN setup.',
    });
  };

  const igLogin = new IgLoginSession(cfg);
  // IG session health is checked on demand (it spawns python + a network call), cached for display.
  let igStatus: { ok: boolean; username?: string; checkedAt?: string } = { ok: false };

  // Read-only overview for the web app's Status and Jobs screens. Never carries a token or credential;
  // `activity` is the last line a running job logged (see ./log.ts for what a line may hold).
  app.get('/status.json', async (_req: Request, res: Response) => {
    const now = Date.now();
    // UTC day start 29 days back: the totals and the 30-day chart cover the same 30 days.
    const since = new Date(now - 29 * 86_400_000).toISOString().slice(0, 10) + 'T00:00:00.000Z';
    res.json({
      at: new Date(now).toISOString(),
      jobs: scheduler.snapshot().map((j) => ({
        id: j.id,
        description: j.description,
        running: j.running,
        activity: j.activity?.slice(0, 300) ?? null,
        manual: j.manual,
        schedule: j.atTime ? `chaque jour à ${j.atTime}` : `toutes les ${j.intervalMinutes} min`,
        nextRunAt: j.nextRunAt ?? null,
        lastRunAt: j.lastRunAt ?? null,
        lastResult: j.lastResult ? { ok: j.lastResult.ok, message: (j.lastResult.message ?? '').slice(0, 200) } : null,
        consecutiveFailures: j.consecutiveFailures,
      })),
      claude: claudeState(await auth.load()),
      instagram: { ok: igStatus.ok, username: igStatus.username ?? null, checkedAt: igStatus.checkedAt ?? null },
      spend30: db.spendSince(since),
      daily: db.spendByDay(since),
    });
  });

  // Recent run history for the web app's Jobs screen (same read-only posture as /status.json).
  app.get('/runs.json', (_req: Request, res: Response) => {
    // notes capped per run (a note-heavy job can list hundreds); notesTotal lets the UI say "+N autres".
    res.json({ runs: db.latestRuns(50).map((r) => ({ ...r, message: r.message.slice(0, 300), notes: r.notes.slice(0, 50), notesTotal: r.notes.length })) });
  });

  // Dry-run reports the manual jobs leave on the state volume, readable before their -apply. GET only.
  const dryRoot = (dir: string): string => path.join(cfg.STATE_DIR, dir);
  app.get('/dry-runs.json', async (_req: Request, res: Response) => {
    const dirs = await Promise.all(
      DRY_DIRS.map(async (dir) => {
        const names = await fs.readdir(dryRoot(dir)).catch(() => [] as string[]);
        const files = (
          await Promise.all(
            names.filter((n) => DRY_FILE.test(n) && !n.includes('..')).map(async (name) => {
              const st = await fs.stat(path.join(dryRoot(dir), name)).catch(() => null);
              return st?.isFile() ? { name, size: st.size, mtime: st.mtime.toISOString() } : null;
            }),
          )
        ).filter((f) => f !== null);
        return { dir, files: files.sort((a, b) => b.mtime.localeCompare(a.mtime)) };
      }),
    );
    res.json({ dirs });
  });

  app.get('/dry-runs/:dir/:file', async (req: Request, res: Response) => {
    const dir = String(req.params.dir);
    const name = String(req.params.file);
    if (!DRY_DIRS.includes(dir) || !DRY_FILE.test(name) || name.includes('..')) return void res.status(404).json({ error: 'not found' });
    const root = path.resolve(dryRoot(dir));
    const file = path.resolve(root, name);
    if (path.dirname(file) !== root) return void res.status(404).json({ error: 'not found' });
    try {
      const st = await fs.stat(file);
      if (!st.isFile()) throw new Error('not a file');
      const fh = await fs.open(file, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, DRY_MAX_BYTES));
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        res.json({ name, mtime: st.mtime.toISOString(), text: buf.subarray(0, bytesRead).toString('utf8'), truncated: st.size > DRY_MAX_BYTES });
      } finally {
        await fh.close();
      }
    } catch {
      res.status(404).json({ error: 'not found' });
    }
  });

  // --- Claude sign-in pipeline -------------------------------------------------------
  app.post('/auth/claude/start', requireTls, (_req: Request, res: Response) => {
    res.json({ url: auth.startSignIn() });
  });

  app.post('/auth/claude/code', requireTls, async (req: Request, res: Response) => {
    try {
      await auth.finishSignIn(String((req.body as { code?: string }).code ?? ''));
      log.info('claude sign-in completed');
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // Escape hatch: paste a token from `claude setup-token` run on any machine.
  app.post('/auth/claude/token', requireTls, async (req: Request, res: Response) => {
    try {
      await auth.saveManualToken(String((req.body as { token?: string }).token ?? ''));
      log.info('claude token stored (manual)');
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.post('/auth/claude/signout', async (_req: Request, res: Response) => {
    await auth.signOut();
    log.info('claude signed out');
    res.json({ ok: true });
  });

  // --- Instagram sign-in pipeline ----------------------------------------------------
  app.post('/auth/ig/login', requireTls, async (req: Request, res: Response) => {
    const body = req.body as { username?: string; password?: string; sessionid?: string };
    try {
      const creds = body.sessionid
        ? { sessionid: body.sessionid }
        : { username: body.username ?? '', password: body.password ?? '' };
      const line = await igLogin.start(creds);
      if (line.status === 'ok') igStatus = { ok: true, username: line.username ?? '', checkedAt: new Date().toISOString() };
      res.json(line);
    } catch (e) {
      res.status(500).json({ status: 'error', message: (e as Error).message });
    } finally {
      // Drop any references to the plaintext password promptly.
      delete body.password;
    }
  });

  app.post('/auth/ig/code', requireTls, async (req: Request, res: Response) => {
    try {
      const line = await igLogin.submitCode(String((req.body as { code?: string }).code ?? ''));
      if (line.status === 'ok') igStatus = { ok: true, username: line.username ?? '', checkedAt: new Date().toISOString() };
      res.json(line);
    } catch (e) {
      res.status(400).json({ status: 'error', message: (e as Error).message });
    }
  });

  app.post('/auth/ig/check', async (_req: Request, res: Response) => {
    const result = await checkSession(cfg);
    igStatus = { ...result, checkedAt: new Date().toISOString() };
    res.json(igStatus);
  });

  app.post('/auth/ig/forget', async (_req: Request, res: Response) => {
    await fs.rm(path.join(cfg.STATE_DIR, 'ig', 'session.json'), { force: true });
    igStatus = { ok: false };
    log.info('ig session forgotten');
    res.json({ ok: true });
  });

  // --- Jobs --------------------------------------------------------------------------
  // The log of a job's current run, or of its last one since the runner started. Read-only.
  app.get('/jobs/:id/log.json', (req: Request, res: Response) => {
    const kept = scheduler.runLog(req.params.id ?? '');
    if (!kept) return void res.status(404).json({ error: 'not found' });
    res.json(kept);
  });

  app.post('/jobs/:id/run', async (req: Request, res: Response) => {
    const started = await scheduler.trigger(req.params.id ?? '');
    res.status(started ? 202 : 409).json({ started });
  });

  // One veille note done again from its source. Only queued here: the job reads the note through
  // the brain and refuses what is not a veille note, so the outcome shows in its run, not in this answer.
  app.post('/veille/reingest', async (req: Request, res: Response) => {
    const body = z.object({ path: z.string().min(1).max(500).regex(/\.md$/) }).safeParse(req.body);
    if (!reingest || !body.success) return void res.status(400).json({ error: 'path of a veille note required' });
    reingest.request(body.data.path);
    await scheduler.trigger(reingest.id); // false when the job is running: that run takes this note too
    res.status(202).json({ started: true });
  });

  // --- Portfolio -----------------------------------------------------------------------
  // The investment ledger: instruments + transactions in, derived positions/PRU/value
  // history out. Writes here carry no credentials, so no requireTls — the OIDC-gated
  // proxy (or brain-mcp's adapter, same network) is the only caller.
  const settingJson = (key: string, fallback: unknown): unknown => {
    try {
      return JSON.parse(db.getSetting(key) ?? '');
    } catch {
      return fallback;
    }
  };

  // Read-only extras for the web app's Portfolio screen: what /portfolio.json does not carry
  // (full instrument rows, one value series per envelope, the audit summary, the settings).
  app.get('/portfolio/view.json', (_req: Request, res: Response) => {
    const instruments = db.instruments();
    const transactions = db.transactions();
    const snapshots = db.snapshots();
    const accounts = [...db.accounts()].sort((a, b) => a.id.localeCompare(b.id));
    const cut = (id: string, label: string, tickers?: ReadonlySet<string>) => {
      const points = valueSeries(transactions, snapshots, tickers);
      return { id, label, points, invested: investedSeries(transactions, points.map((p) => p.date), tickers) };
    };
    // No accounts yet: the portfolio as one line.
    const series = accounts.length
      ? accounts.map((a) => cut(a.id, a.label, new Set(instruments.filter((i) => (i.account ?? '') === a.id).map((i) => i.ticker))))
      : [cut('', 'Portefeuille')];
    const raw = settingJson('audit_summary', null) as { date?: unknown; text?: unknown } | null;
    res.json({
      instruments,
      series,
      summary: raw && typeof raw.date === 'string' && typeof raw.text === 'string' && raw.text ? { date: raw.date, text: raw.text } : null,
      settings: {
        profile: settingJson('profile', {}),
        reddit_subs: settingJson('reddit_subs', []),
        news_rss: settingJson('news_rss', []),
      },
    });
  });

  // Machine-readable portfolio for brain-mcp's `runner` adapter: the exact JSON the audit
  // prompt reads, plus the value history the dashboard chart plots and the raw ledger rows
  // (ids included — edit_transaction on the MCP side targets a row by id).
  app.get('/portfolio.json', (_req: Request, res: Response) => {
    res.json({
      ...composePortfolioJson(db),
      series: valueSeries(db.transactions(), db.snapshots()),
      transactions: db.transactions(),
    });
  });

  const TxBody = z.object({
    at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
    ticker: z.string().min(1),
    side: z.enum(['buy', 'sell']),
    quantity: z.coerce.number().positive(),
    unitPrice: z.coerce.number().nonnegative(),
    fees: z.coerce.number().nonnegative().default(0),
    note: z.string().default(''),
    /** No money crossed the envelope (fee taken in units, reinvested coupon, arbitrage leg). */
    internal: z.boolean().optional(),
  });

  // Shared add/edit checks; excludeId keeps an edited sell from counting itself as held.
  const txError = (t: z.infer<typeof TxBody>, excludeId?: number): string | null => {
    if (!db.instruments().some((i) => i.ticker === t.ticker)) {
      return `Unknown instrument '${t.ticker}' — add it below first.`;
    }
    if (t.side === 'sell') {
      const held =
        derivePositions(db.transactions().filter((x) => x.id !== excludeId)).get(t.ticker)?.quantity ?? 0;
      if (t.quantity > held) return `Cannot sell ${t.quantity} ${t.ticker}: only ${held} held.`;
    }
    return null;
  };

  /**
   * One row, or a whole statement at once via `{transactions: [...]}` — loading a provider's relevé
   * de situation means ~100 rows, and a per-row round trip would leave a half-loaded ledger on any
   * interruption. All-or-nothing: rows are validated in ledger order (so a sell is checked against
   * the quantity its predecessors in the SAME batch establish) and a single bad row rejects the lot.
   */
  app.post('/portfolio/tx', (req: Request, res: Response) => {
    const body = req.body as { transactions?: unknown };
    const batch = Array.isArray(body?.transactions);
    const parsed = z
      .array(TxBody)
      .safeParse(batch ? body.transactions : [req.body]);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
      return;
    }
    if (parsed.data.length === 0) {
      res.status(400).json({ error: 'transactions must not be empty' });
      return;
    }
    const rows = [...parsed.data].sort((a, b) => a.at.localeCompare(b.at));
    const insertAll = db.transaction(() => {
      rows.forEach((t, n) => {
        const err = txError(t);
        if (err) throw new Error(rows.length > 1 ? `row ${n + 1} (${t.at} ${t.ticker}): ${err}` : err);
        db.addTransaction(t);
      });
    });
    try {
      insertAll();
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
      return;
    }
    log.info('transactions recorded', { rows: rows.length, tickers: [...new Set(rows.map((t) => t.ticker))].length });
    res.json({ ok: true, recorded: rows.length });
  });

  app.post('/portfolio/tx/:id', (req: Request, res: Response) => {
    const id = Number(req.params.id);
    const parsed = TxBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
      return;
    }
    const err = txError(parsed.data, id);
    if (err) {
      res.status(400).json({ error: err });
      return;
    }
    // An edit rewrites the whole row; `internal` alone is kept when omitted, so a caller fixing a
    // price cannot drop the flag by not resending it.
    const internal = parsed.data.internal ?? db.transactions().find((t) => t.id === id)?.internal;
    if (!db.updateTransaction({ id, ...parsed.data, internal })) {
      res.status(404).json({ error: `Transaction #${id} not found.` });
      return;
    }
    log.info('transaction updated', { id, ticker: parsed.data.ticker, side: parsed.data.side, quantity: parsed.data.quantity });
    res.json({ ok: true });
  });

  /**
   * Second opinion when Yahoo's ISIN *search* comes up empty — which happens for non-listed French
   * funds (FCPR, institutional clean shares) that Yahoo nonetheless PRICES, just under their
   * Morningstar id rather than anything ISIN-indexed. Boursorama's search maps ISIN → that id, and
   * `<id>.F` is the Yahoo symbol the quote poller can then use every day.
   *
   * Verified against a real statement: FR0000000001 → 0P0000DEMO.F returns 107.43 / 108.31 / 107.83,
   * the exact valeurs de part the insurer printed. Scraping, so it is deliberately last-resort and
   * failure-tolerant: a layout change costs a lookup, never a wrong price — the caller falls back to
   * manual entry, and a line no source carries at all is priced off its own ledger.
   */
  const boursoramaLookup = async (isin: string): Promise<LookupResult[]> => {
    const r = await lookupFetch(`https://www.boursorama.com/recherche/ajax?query=${isin}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!r.ok) throw new Error(`Boursorama search HTTP ${r.status}`);
    const html = await r.text();
    const id = /opcvm\/cours\/(0P[0-9A-Z]{8})/.exec(html)?.[1];
    if (!id) return [];
    const name = /search__item-title[^>]*>([^<]+)</.exec(html)?.[1]?.trim() ?? '';
    return [{ symbol: `${id}.F`, name, exchange: 'Morningstar (via Boursorama)', type: 'MUTUALFUND' }];
  };

  // ISIN → listing lookup via Yahoo Finance search, so instruments are added from the
  // authoritative identifier instead of hand-typed symbols. Fields stay editable client-side:
  // when Yahoo blocks the server IP (it sometimes does), manual entry still works.
  app.get('/portfolio/lookup', async (req: Request, res: Response) => {
    const isin = String(req.query.isin ?? '').trim().toUpperCase();
    if (!/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin)) {
      res.status(400).json({ error: `'${isin}' is not an ISIN (12 chars, e.g. FR0011871128).` });
      return;
    }
    try {
      const r = await lookupFetch(
        `https://query1.finance.yahoo.com/v1/finance/search?q=${isin}&quotesCount=6&newsCount=0`,
        { headers: { 'User-Agent': 'Mozilla/5.0' } },
      );
      if (!r.ok) throw new Error(`Yahoo search HTTP ${r.status}`);
      const data = (await r.json()) as {
        quotes?: Array<{ symbol?: string; shortname?: string; longname?: string; exchDisp?: string; exchange?: string; quoteType?: string }>;
      };
      const results: LookupResult[] = (data.quotes ?? [])
        .filter((q) => q.symbol)
        .map((q) => ({
          symbol: q.symbol as string,
          name: q.longname || q.shortname || '',
          exchange: q.exchDisp || q.exchange || '',
          type: q.quoteType || '',
        }))
        // Euronext Paris first — the PEA-relevant listing when an ISIN trades on several venues.
        .sort((a, b) => Number(b.symbol.endsWith('.PA')) - Number(a.symbol.endsWith('.PA')));
      if (results.length === 0) {
        const fallback = await boursoramaLookup(isin).catch(() => []);
        if (fallback.length === 0) {
          res.status(404).json({ error: `No listing found for ${isin} (Yahoo and Boursorama).` });
          return;
        }
        res.json({ isin, results: fallback });
        return;
      }
      res.json({ isin, results });
    } catch (e) {
      // Yahoo unreachable/blocked entirely — Boursorama is also the standby for that.
      const fallback = await boursoramaLookup(isin).catch(() => []);
      if (fallback.length > 0) {
        res.json({ isin, results: fallback });
        return;
      }
      res.status(502).json({ error: `Lookup failed (${(e as Error).message}) — fill the fields manually.` });
    }
  });

  // Closing price of an instrument on (or last trading day before) a date — the tx form's
  // unit-price default. Yahoo daily chart first; the local snapshot table as fallback.
  app.get('/portfolio/price', async (req: Request, res: Response) => {
    const ticker = String(req.query.ticker ?? '').trim().toUpperCase();
    const date = String(req.query.date ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      return;
    }
    const instr = db.instruments().find((i) => i.ticker === ticker);
    if (!instr) {
      res.status(404).json({ error: `Unknown instrument '${ticker}'.` });
      return;
    }
    try {
      if (!instr.yahooSymbol) throw new Error('no yahoo symbol on this instrument');
      const q = await fetchYahooClose(instr.yahooSymbol, date, lookupFetch);
      res.json({ price: q.price, asOf: q.asOf, currency: q.currency, source: 'yahoo' });
    } catch (e) {
      const snap = db
        .snapshots()
        .filter((s) => s.ticker === ticker && s.date <= date)
        .sort((a, b) => a.date.localeCompare(b.date))
        .pop();
      if (snap) {
        res.json({ price: snap.price, asOf: snap.date, currency: snap.currency, source: 'snapshot' });
        return;
      }
      res.status(502).json({ error: `No price found (${(e as Error).message}).` });
    }
  });

  const AccountBody = z.object({
    id: z.string().min(1).max(32).regex(/^[a-z0-9][a-z0-9-]*$/, 'id must be lowercase kebab-case'),
    label: z.string().min(1),
    kind: z.string().max(24).default(''),
    currency: z.string().max(8).default('EUR'),
    managed: z.boolean().default(false),
  });

  app.post('/portfolio/account', (req: Request, res: Response) => {
    const parsed = AccountBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
      return;
    }
    const a = parsed.data;
    db.upsertAccount({ ...a, managed: a.managed ? 1 : 0 });
    log.info('account upserted', { id: a.id });
    res.json({ ok: true });
  });

  /**
   * Every field but the ticker is optional, and an omitted one KEEPS its stored value — this is a
   * partial update, not a replace. Filing an existing line under an account must not cost it the
   * ISIN and yahoo_symbol the caller didn't bother to resend: that would silently unprice it.
   * `name` is required only when the instrument is new.
   */
  const InstrumentBody = z.object({
    ticker: z.string().min(1).max(16),
    name: z.string().min(1).optional(),
    isin: z.string().optional(),
    yahooSymbol: z.string().optional(),
    /** Free grouping label — allocation benchmarks are the profile's business, not the app's. */
    bucket: z.string().max(40).optional(),
    role: z.string().optional(),
    watch: z.boolean().optional(),
    /** Owning envelope; must exist so a typo cannot silently orphan a line. */
    account: z.string().optional(),
    /**
     * The audit's watchlist memory for this line — why it is watched and until when. Replaces the
     * stored note wholesale (unlike the fields above): the caller reads the current one off
     * portfolio.json, so a partial merge would just be a second way to lose the log.
     */
    watchNote: z
      .object({
        introduced: z.string().default(''),
        introPrice: z.number().nullable().default(null),
        thesis: z.string().default(''),
        entryCondition: z.string().default(''),
        reviewBy: z.string().default(''),
        status: z.string().default('watching'),
        log: z.array(z.object({ date: z.string(), note: z.string() })).default([]),
        confidence: z.enum(['high', 'medium', 'low', '']).default(''),
      })
      .optional(),
  });

  app.post('/portfolio/instrument', (req: Request, res: Response) => {
    const parsed = InstrumentBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
      return;
    }
    const { ticker: rawTicker, watch, watchNote, ...fields } = parsed.data;
    const ticker = rawTicker.toUpperCase().trim();
    const existing = db.instruments().find((i) => i.ticker === ticker);
    if (!existing && !fields.name) {
      res.status(400).json({ error: `New instrument '${ticker}' needs a name.` });
      return;
    }
    if (fields.account && !db.accounts().some((a) => a.id === fields.account)) {
      res.status(400).json({ error: `Unknown account '${fields.account}' — create it first.` });
      return;
    }
    const base = existing ?? { ticker, name: '', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 0, account: '' };
    const defined = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    db.upsertInstrument({ ...base, ...defined, ticker, ...(watch !== undefined && { watch: watch ? 1 : 0 }) });
    // After the instrument: the note's FK needs the row to exist (a new piste registers both at once).
    if (watchNote) db.upsertWatchNote({ ...watchNote, ticker, log: watchNote.log.slice(-50) });
    log.info('instrument upserted', { ticker, account: fields.account ?? base.account, note: !!watchNote });
    res.json({ ok: true });
  });

  const SettingsBody = z.object({
    profile: z.record(z.string(), z.unknown()),
    reddit_subs: z.array(z.string()),
    news_rss: z.array(z.string()),
  });

  app.post('/portfolio/settings', (req: Request, res: Response) => {
    let raw: unknown;
    try {
      raw = JSON.parse(String((req.body as { settings?: string }).settings ?? ''));
    } catch {
      res.status(400).json({ error: 'Settings must be valid JSON.' });
      return;
    }
    const parsed = SettingsBody.safeParse(raw);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
      return;
    }
    db.setSetting('profile', JSON.stringify(parsed.data.profile));
    db.setSetting('reddit_subs', JSON.stringify(parsed.data.reddit_subs));
    db.setSetting('news_rss', JSON.stringify(parsed.data.news_rss));
    log.info('portfolio settings updated');
    res.json({ ok: true });
  });

  return app;
}

/** One candidate listing for an ISIN — Yahoo search, or the Boursorama/Morningstar standby. */
interface LookupResult {
  symbol: string;
  name: string;
  exchange: string;
  type: string;
}
