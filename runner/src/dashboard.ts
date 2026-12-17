import path from 'node:path';
import { promises as fs } from 'node:fs';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { log } from './log.js';
import type { RunnerConfig } from './config.js';
import type { ClaudeAuth } from './claude.js';
import { FAILURE_ALERT_THRESHOLD, type JobScheduler } from './scheduler.js';
import { IgLoginSession, checkSession } from './ig.js';
import type { Instrument, RunnerDb, RunRow, RunSpend, Transaction } from './db.js';
import { accountViews, composePortfolioJson, derivePositions, investedSeries, positionViews, valueSeries } from './portfolio.js';
import type { AccountView, PositionView, ValuePoint } from './portfolio.js';
import { fetchYahooClose } from './yahoo.js';

/**
 * The shared status + auth page — the one browser-facing surface of the runner. Both
 * sign-ins are guided pipelines: Claude via PKCE (user pastes the one code Anthropic
 * displays), Instagram via a real login form proxied to instagrapi (2FA/challenge codes
 * round-trip through the page). Credentials are never logged, never echoed, never stored —
 * only the resulting token / session.json persist, on the /state volume.
 *
 * Visual design implemented from the "Brain Runner" Claude Design handoff (health strip,
 * job grid, account cards). Server-rendered; the only client JS is the guided flows.
 */

/** Claude account state as both the page and /status.json show it — never the token itself. */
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

export function buildDashboard(
  cfg: RunnerConfig,
  auth: ClaudeAuth,
  scheduler: JobScheduler,
  db: RunnerDb,
  lookupFetch: typeof fetch = fetch,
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

  // Read-only overview for the brain's Status page. Never carries a token, credential or URL.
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

  app.get('/', async (req: Request, res: Response) => {
    const token = await auth.load();
    const graphHeader = req.headers['x-brain-graph-url'];
    res.type('html').send(renderPage({
      vaultName: cfg.OBSIDIAN_VAULT_NAME,
      host: req.headers.host ?? `brain-runner:${cfg.DASHBOARD_PORT}`,
      // Set by the web container's /ui/runner proxy — renders a back-link to the graph UI.
      graphUrl: typeof graphHeader === 'string' ? graphHeader : undefined,
      credsAllowed: isSecure(req) || cfg.ALLOW_INSECURE_AUTH,
      jobs: scheduler.snapshot(),
      runs: db.latestRuns(200),
      spend30: db.spendSince(new Date(Date.now() - 30 * 86_400_000).toISOString()),
      claude: claudeState(token),
      ig: igStatus,
    }));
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
  app.post('/jobs/:id/run', async (req: Request, res: Response) => {
    const started = await scheduler.trigger(req.params.id ?? '');
    res.status(started ? 202 : 409).json({ started });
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

  app.get('/portfolio', (req: Request, res: Response) => {
    const graphHeader = req.headers['x-brain-graph-url'];
    const instruments = db.instruments();
    const transactions = db.transactions();
    const snapshots = db.snapshots();
    const accounts = db.accounts();
    const positions = positionViews(instruments, transactions, snapshots);
    // One series per envelope. Hue is assigned by account id (stable sort), never by value or
    // rank — an account keeps its colour when the ordering of the table changes.
    const series = [...accounts]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((a, n) => {
        const tickers = new Set(instruments.filter((i) => (i.account ?? '') === a.id).map((i) => i.ticker));
        const points = valueSeries(transactions, snapshots, tickers);
        return {
          label: a.label,
          color: `var(--s${(n % 6) + 1})`,
          points,
          invested: investedSeries(transactions, points.map((p) => p.date), tickers),
        };
      });
    res.type('html').send(
      renderPortfolioPage({
        host: req.headers.host ?? `brain-runner:${cfg.DASHBOARD_PORT}`,
        graphUrl: typeof graphHeader === 'string' ? graphHeader : undefined,
        credsAllowed: isSecure(req) || cfg.ALLOW_INSECURE_AUTH,
        instruments,
        transactions,
        accounts: accountViews(accounts, positions, transactions),
        positions,
        // No accounts yet → the portfolio as one line, exactly as before they existed.
        series: series.length
          ? series
          : [
              (() => {
                const points = valueSeries(transactions, snapshots);
                return {
                  label: 'Portfolio',
                  color: 'var(--s1)',
                  points,
                  invested: investedSeries(transactions, points.map((p) => p.date)),
                };
              })(),
            ],
        summary: (() => {
          const raw = settingJson('audit_summary', null) as { date?: unknown; text?: unknown } | null;
          return raw && typeof raw.date === 'string' && typeof raw.text === 'string' && raw.text
            ? { date: raw.date, text: raw.text }
            : undefined;
        })(),
        settingsJson: JSON.stringify(
          {
            profile: settingJson('profile', {}),
            reddit_subs: settingJson('reddit_subs', []),
            news_rss: settingJson('news_rss', []),
          },
          null,
          2,
        ),
      }),
    );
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
    if (!db.updateTransaction({ id, ...parsed.data })) {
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
    profile: z.record(z.unknown()),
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

interface PageState {
  vaultName: string;
  host: string;
  /** When served through the web container's /ui/runner proxy: where the graph UI lives. */
  graphUrl?: string | undefined;
  /** TLS (or the explicit override) — when false, credential forms render disabled with a hint. */
  credsAllowed: boolean;
  jobs: ReturnType<JobScheduler['snapshot']>;
  /** Recent run history from the DB — the produced-notes list is derived from it. */
  runs: RunRow[];
  /** Per-job totals over the last 30 days (time, claude tokens, notional cost). */
  spend30: Record<string, RunSpend & { runs: number }>;
  claude: { signedIn: boolean; obtainedAt: string; hasRefresh: boolean; expired: boolean; daysLeft: number | null };
  ig: { ok: boolean; username?: string; checkedAt?: string };
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** ISO → local "YYYY-MM-DD HH:MM" (state stores UTC; the owner reads wall-clock time). */
const localTs = (iso: string): string => new Date(iso).toLocaleString('sv-SE').slice(0, 16);

const GUARD_TEXT = 'Front with TLS or enable the first-boot override to submit credentials over plain HTTP.';

/** Money for the portfolio page — fr-FR grouping, plain € suffix (no NBSP surprises). */
const eur = (n: number): string =>
  `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;

/** Aggregate health for the strip at the top: worst job first, then account nags. */
function health(s: PageState): { level: 'ok' | 'warn' | 'bad'; title: string; detail: string; pushSent: boolean } {
  const failing = s.jobs.find((j) => j.consecutiveFailures >= FAILURE_ALERT_THRESHOLD);
  if (failing) {
    return {
      level: 'bad',
      title: `${failing.id} has failed ${failing.consecutiveFailures} times in a row`,
      detail: `${failing.lastResult?.message ?? 'Unknown error'} — check the accounts below.`,
      pushSent: true,
    };
  }
  const failed = s.jobs.find((j) => !j.running && j.lastResult && !j.lastResult.ok);
  if (failed) {
    return {
      level: 'bad',
      title: `Last run of ${failed.id} failed`,
      detail: failed.lastResult?.message ?? 'Unknown error.',
      pushSent: false,
    };
  }
  const issues: string[] = [];
  if (!s.claude.signedIn) issues.push('Claude not connected');
  else if (s.claude.expired) issues.push('Claude token expired');
  else if (!s.claude.hasRefresh && s.claude.daysLeft !== null && s.claude.daysLeft <= 14)
    issues.push('Claude session expiring soon');
  if (!s.ig.ok) issues.push('Instagram not connected');
  if (issues.length) return { level: 'warn', title: 'Attention needed', detail: issues.join(' · '), pushSent: false };
  const running = s.jobs.find((j) => j.running);
  if (running) return { level: 'ok', title: 'A job is running', detail: `${running.id} is running…`, pushSent: false };
  const total = s.jobs.reduce((n, j) => n + j.totalItems, 0);
  const soonest = s.jobs.map((j) => j.nextRunAt).filter((v): v is string => Boolean(v)).sort()[0];
  const next = soonest ? `Next run ${localTs(soonest)} · ` : '';
  return { level: 'ok', title: 'All systems nominal', detail: `${next}${total} items produced to date · both accounts connected.`, pushSent: false };
}

/** "30d · 12 runs · 41 min · 1.2M tok · ≈$3.40", or '' before any run. */
export function spendLine(sp: (RunSpend & { runs: number }) | undefined): string {
  if (!sp || sp.runs === 0) return '';
  const min = sp.ms / 60_000;
  const time = min >= 1 ? `${Math.round(min)} min` : `${Math.round(sp.ms / 1000)} s`;
  const t = sp.tokensIn + sp.tokensOut;
  const tokens = t >= 1e6 ? `${(t / 1e6).toFixed(1)}M` : t >= 1e3 ? `${Math.round(t / 1e3)}k` : String(t);
  const claude = sp.calls > 0 ? ` · ${tokens} tok · ≈$${sp.costUsd.toFixed(2)}` : '';
  return `30d · ${sp.runs} run${sp.runs > 1 ? 's' : ''} · ${time}${claude}`;
}

function jobRow(j: PageState['jobs'][number], spend: string): string {
  const isFail = !j.running && j.lastResult !== undefined && !j.lastResult.ok;
  const isOk = !j.running && j.lastResult !== undefined && j.lastResult.ok;
  const isNever = !j.running && j.lastResult === undefined;
  const failing = j.consecutiveFailures >= FAILURE_ALERT_THRESHOLD;
  const dot = isFail ? 'var(--bad)' : j.running ? 'var(--accent)' : isNever ? 'var(--tx3)' : 'var(--ok)';

  let result: string;
  if (j.running) {
    result =
      '<span class="stat" style="color:var(--accent)"><span class="runbar"><span></span></span>running</span>';
  } else if (isFail) {
    result =
      `<div style="min-width:0"><span class="stat" style="color:var(--bad)"><span class="dot" style="background:var(--bad)"></span>failed</span>` +
      `<div class="submsg" style="color:var(--bad);opacity:.85">${esc(j.lastResult?.message ?? '')}</div></div>`;
  } else if (isOk) {
    result =
      `<div style="min-width:0"><span class="stat" style="color:var(--ok)"><span class="dot" style="background:var(--ok)"></span>ok</span>` +
      (j.lastResult?.message ? `<div class="submsg" style="color:var(--tx3)">${esc(j.lastResult.message)}</div>` : '') +
      '</div>';
  } else {
    result = '<span style="font:600 13px/1 var(--mono);color:var(--tx3)">—</span>';
  }

  const action = j.running
    ? '<button class="ghost" disabled style="cursor:default;background:var(--inset);color:var(--tx3);border-color:var(--line)">Running…</button>'
    : `<button class="btn" onclick="post('jobs/${esc(j.id)}/run').then(refresh)">Run now</button>`;

  return `<div class="jobrow${isFail ? ' badrow' : ''}${failing ? ' failring' : ''}">
    <div class="cell" data-l="Job" style="min-width:0">
      <div style="display:flex;align-items:center;gap:8px;min-width:0">
        <span class="dot" style="background:${dot}${j.running ? ';animation:br-pulse 1.3s ease-in-out infinite' : ''}"></span>
        <div style="min-width:0">
          <div style="font:600 13.5px/1.2 var(--sans);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(j.id)}</div>
          <div style="font:500 11px/1.3 var(--sans);color:var(--tx3);margin-top:2px">${esc(j.description)}</div>
          ${spend ? `<div title="Last 30 days: runs, run time, Claude tokens, and what they would cost at API list prices (billed on the subscription)" style="font:500 11px/1.3 var(--mono);color:var(--tx3);margin-top:2px">${esc(spend)}</div>` : ''}
        </div>
      </div>
    </div>
    <div class="cell" data-l="Result" style="min-width:0">${result}</div>
    <div class="cell" data-l="Last run" style="font:500 12px/1.3 var(--mono);color:var(--tx2)">${j.lastRunAt ? esc(localTs(j.lastRunAt)) : '—'}</div>
    <div class="cell" data-l="Next run" style="font:500 12px/1.3 var(--mono);color:var(--tx2)">${j.nextRunAt ? esc(localTs(j.nextRunAt)) : '—'}</div>
    <div class="cell" data-l="Items" style="font:600 12.5px/1 var(--mono);text-align:right">${j.totalItems}</div>
    <div class="cell cell-act" style="text-align:right">${action}</div>
  </div>`;
}

/** Shared stylesheet — one look for the jobs page and the portfolio page. */
const CSS = `
  :root{
    --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
    --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
    --gap:16px;
    --bg:#0d1015;--bg2:#090c11;--card:#141922;--card2:#1a212c;--line:#222a35;--line2:#2c3543;--inset:#0b0e13;
    --tx:#e8edf3;--tx2:#93a0b0;--tx3:#5c6774;
    --ok:#40c98a;--okbg:rgba(64,201,138,.13);--okln:rgba(64,201,138,.32);
    --warn:#e0a54a;--warnbg:rgba(224,165,74,.13);--warnln:rgba(224,165,74,.34);
    --bad:#f0616d;--badbg:rgba(240,97,109,.13);--badln:rgba(240,97,109,.38);
    --accent:#6b78f0;--accent-h:#7f8bf5;--accent-soft:rgba(107,120,240,.16);--accent-tx:#fff;
    --brain:#ff6faf;--brain-glow:rgba(255,111,175,.35);
    /* Categorical series slots, stepped for the DARK card surface (#141922) and validated there:
       lightness band, chroma floor, CVD separation, contrast. Assigned by account id order so a
       series keeps its hue whatever the values do. Light mode restates them, it does not flip. */
    --s1:#3987e5;--s2:#008300;--s3:#d55181;--s4:#c98500;--s5:#199e70;--s6:#d95926;
    --shadow:0 1px 0 rgba(255,255,255,.02),0 6px 22px rgba(0,0,0,.34);
    --shadow-sm:0 1px 3px rgba(0,0,0,.3);
  }
  [data-theme="light"]{
    --bg:#eef1f6;--bg2:#e6eaf1;--card:#ffffff;--card2:#f4f6fa;--line:#e1e6ee;--line2:#d2d9e4;--inset:#f2f4f8;
    --tx:#1b212b;--tx2:#586472;--tx3:#8a95a3;
    --ok:#159a5f;--okbg:rgba(21,154,95,.1);--okln:rgba(21,154,95,.26);
    --warn:#b3781a;--warnbg:rgba(179,120,26,.1);--warnln:rgba(179,120,26,.3);
    --bad:#d63a48;--badbg:rgba(214,58,72,.09);--badln:rgba(214,58,72,.3);
    --accent:#4d5ce6;--accent-h:#3f4ed8;--accent-soft:rgba(77,92,230,.1);
    --brain:#e8559a;--brain-glow:rgba(232,85,154,.28);
    --s1:#2a78d6;--s2:#008300;--s3:#e87ba4;--s4:#eda100;--s5:#1baf7a;--s6:#eb6834;
    --shadow:0 1px 2px rgba(20,30,50,.05),0 6px 18px rgba(20,30,50,.07);
    --shadow-sm:0 1px 2px rgba(20,30,50,.06);
  }
  *{box-sizing:border-box}
  html,body{margin:0;background:var(--bg)}
  body{color:var(--tx);font-family:var(--sans);-webkit-font-smoothing:antialiased;min-height:100vh}
  a{color:var(--accent);text-decoration:none}
  a:hover{color:var(--accent-h);text-decoration:underline}
  input::placeholder{color:var(--tx3)}
  ::-webkit-scrollbar{width:10px;height:10px}
  ::-webkit-scrollbar-thumb{background:var(--line2);border-radius:6px}
  ::-webkit-scrollbar-track{background:transparent}
  @keyframes br-pulse{0%,100%{opacity:.5;transform:scale(.9)}50%{opacity:1;transform:scale(1.35)}}
  @keyframes br-brainpulse{0%,100%{opacity:.55;transform:scale(1)}50%{opacity:1;transform:scale(1.25)}}
  @keyframes br-ring{0%{box-shadow:0 0 0 0 var(--badln)}70%{box-shadow:0 0 0 10px rgba(240,97,109,0)}100%{box-shadow:0 0 0 0 rgba(240,97,109,0)}}
  @keyframes br-bar{0%{transform:translateX(-100%)}100%{transform:translateX(320%)}}
  @keyframes br-in{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
  .wrap{max-width:960px;margin:0 auto;padding:22px 20px 60px}
  .hidden{display:none!important}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);overflow:hidden}
  .panel{background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);padding:16px 17px;animation:br-in .3s ease}
  .sechead{display:flex;align-items:baseline;gap:10px;margin:var(--gap) 0 9px}
  .sechead h2{font:700 13px/1 var(--sans);letter-spacing:.02em;margin:0}
  .secmeta{font:600 10.5px/1 var(--mono);color:var(--tx3);letter-spacing:.05em}
  .th{font:600 10.5px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--tx3)}
  .jobhead{display:grid;grid-template-columns:1.7fr 1.15fr 1.15fr 1.15fr .55fr auto;gap:14px;padding:11px 16px;border-bottom:1px solid var(--line);background:var(--card2)}
  .jobrow{display:grid;grid-template-columns:1.7fr 1.15fr 1.15fr 1.15fr .55fr auto;gap:14px;padding:14px 16px;align-items:center;border-top:1px solid var(--line)}
  .badrow{background:var(--badbg)}
  .failring{box-shadow:inset 3px 0 0 var(--bad)}
  .notehead{grid-template-columns:1fr 1.4fr 3fr;padding:10px 16px}
  .noterow{display:grid;grid-template-columns:1fr 1.4fr 3fr;gap:14px;padding:11px 16px;border-top:1px solid var(--line);align-items:center}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;flex:none}
  .stat{display:inline-flex;align-items:center;gap:6px;font:600 12px/1 var(--sans)}
  .submsg{font:500 11px/1.4 var(--sans);margin-top:4px;max-width:260px}
  .runbar{position:relative;width:26px;height:5px;border-radius:3px;background:var(--accent-soft);overflow:hidden;display:inline-block}
  .runbar span{position:absolute;top:0;left:0;height:100%;width:35%;border-radius:3px;background:var(--accent);animation:br-bar 1.1s linear infinite}
  .btn{background:var(--accent);color:var(--accent-tx);border:0;border-radius:8px;padding:7px 14px;font:600 12px var(--sans);cursor:pointer;white-space:nowrap}
  .btn:hover{background:var(--accent-h)}
  .cta{display:inline-block;width:100%;text-align:center;background:var(--accent);color:var(--accent-tx);border:0;border-radius:8px;padding:9px 15px;font:600 13px var(--sans);cursor:pointer;transition:background .12s}
  .cta:hover{background:var(--accent-h)}
  .ghost{background:transparent;color:var(--tx2);border:1px solid var(--line2);border-radius:8px;padding:7px 13px;font:600 12px var(--sans);cursor:pointer}
  .ghost:hover{color:var(--tx);border-color:var(--tx3)}
  .input{width:100%;background:var(--inset);border:1px solid var(--line2);border-radius:8px;color:var(--tx);font:500 13px var(--sans);padding:9px 11px;outline:none}
  .input:focus{border-color:var(--accent)}
  .banner{display:flex;align-items:flex-start;gap:10px;border-radius:10px;padding:11px 13px;border:1px solid var(--line)}
  .b-ok{background:var(--okbg);border-color:var(--okln)}
  .b-warn{background:var(--warnbg);border-color:var(--warnln)}
  .b-bad{background:var(--badbg);border-color:var(--badln)}
  .guard{margin-top:9px;font:500 11px/1.45 var(--sans);color:var(--warn);background:var(--warnbg);border:1px solid var(--warnln);border-radius:8px;padding:8px 10px}
  .guarded{opacity:.42;pointer-events:none;filter:saturate(.4)}
  .fbbtn{display:flex;align-items:center;gap:7px;background:none;border:0;padding:0;cursor:pointer;font:600 11px/1 var(--mono);color:var(--tx3);letter-spacing:.04em}
  .fbbtn:hover{color:var(--tx2)}
  .caret{display:inline-block;transition:transform .15s}
  .fbbtn.open .caret{transform:rotate(90deg)}
  .fbbody{margin-top:11px;animation:br-in .2s ease}
  .fbhint{font:500 11.5px/1.5 var(--sans);color:var(--tx3);margin:0 0 9px}
  .fbhint code{font:600 11px var(--mono);color:var(--tx2);background:var(--inset);padding:2px 6px;border-radius:5px}
  .fallback{margin-top:15px;padding-top:14px;border-top:1px dashed var(--line)}
  .cardhead{display:flex;align-items:center;gap:9px;margin-bottom:14px}
  .cardhead h2{font:700 14px/1 var(--sans);margin:0}
  .cardtag{font:600 10px/1 var(--mono);color:var(--tx3);letter-spacing:.05em;margin-left:auto}
  .steps{display:flex;align-items:center;gap:8px;font:600 11px/1 var(--mono);color:var(--tx3);margin-bottom:11px}
  .stepnum{width:18px;height:18px;border-radius:50%;background:var(--accent);color:#fff;display:inline-flex;align-items:center;justify-content:center;font:700 11px var(--sans)}
  .stepline{flex:1;height:1px;background:var(--line)}
  .steplink{display:flex;align-items:center;gap:9px;background:var(--inset);border:1px solid var(--line2);border-radius:9px;padding:10px 12px;font:500 12px var(--mono);word-break:break-all}
  .msg{margin-top:9px;font:500 12px/1.45 var(--sans);color:var(--bad);white-space:pre-wrap}
  .msg:empty{display:none}
  .cols2{display:grid;grid-template-columns:1fr 1fr;gap:var(--gap);margin-top:var(--gap)}
  @media(max-width:760px){.cols2{grid-template-columns:1fr}}
  @media(max-width:600px){
    .jobhead{display:none!important}
    .jobrow{grid-template-columns:1fr!important;row-gap:2px!important;padding:13px 15px!important}
    .jobrow .cell{display:flex!important;justify-content:space-between!important;align-items:center;gap:12px;padding:3px 0}
    .jobrow .cell::before{content:attr(data-l);color:var(--tx3);font:600 10.5px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase}
    .jobrow .cell-act{padding-top:9px!important}
    .noterow{grid-template-columns:1fr!important;row-gap:3px!important}
    .noterow .ncell::before{content:attr(data-l);color:var(--tx3);font:600 10px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;margin-right:8px}
  }
  table.grid{width:100%;border-collapse:collapse}
  .grid th{font:600 10.5px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--tx3);text-align:left;padding:11px 14px;background:var(--card2);border-bottom:1px solid var(--line);white-space:nowrap}
  .grid td{padding:11px 14px;border-top:1px solid var(--line);font:500 12.5px/1.4 var(--sans)}
  .grid th.num,.grid td.num{text-align:right;font-family:var(--mono)}
  .scroll{overflow-x:auto}
  .field{display:flex;flex-direction:column;gap:5px;min-width:0}
  .field label{font:600 10.5px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--tx3)}
  .formgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px}
  textarea.input{font-family:var(--mono);font-size:12px;line-height:1.5;min-height:220px;resize:vertical}
`;

/** Document head shared by every dashboard page (theme bootstrap + the stylesheet). No web fonts:
 *  a page view must not call a third party — the navbar's font stacks fall back to system fonts. */
const PAGE_HEAD = (title: string): string => `<!doctype html>
<html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<script>try{var t=localStorage.getItem('br-theme');if(t)document.documentElement.setAttribute('data-theme',t)}catch(e){}</script>
<style>${CSS}</style></head><body>`;

/**
 * Shared page header, emitted BEFORE the content .wrap. Proxied under /ui/runner it reproduces the
 * graph UI's top bar verbatim (full-bleed 60px dark bar, pulse-dot brand, GRAPH | JOBS | PORTFOLIO
 * pills in the graph's fixed colors — the bar stays dark in both themes, exactly like /ui) so the
 * three screens read as one endpoint; standalone it keeps the brain-runner identity with the same
 * tabs. All links are relative so the same markup works at / and under the proxy prefix.
 */
function pageHeader(
  host: string,
  credsAllowed: boolean,
  graphUrl: string | undefined,
  active: 'jobs' | 'portfolio',
): string {
  if (graphUrl) {
    // Exact clone of the graph page's header (src/ui.ts) — fixed colors, not theme vars.
    const tab = (label: string, href: string, isActive: boolean): string =>
      isActive
        ? `<span style="padding:7px 13px;border-radius:7px;font:600 11px 'IBM Plex Mono',var(--mono);letter-spacing:.1em;background:#0f2a2b;color:#5ee9d8;box-shadow:inset 0 0 0 1px rgba(94,233,216,.35)">${label}</span>`
        : `<a href="${esc(href)}" style="padding:7px 13px;border-radius:7px;font:600 11px 'IBM Plex Mono',var(--mono);letter-spacing:.1em;color:#7c8a9a;text-decoration:none">${label}</a>`;
    return `<header style="display:flex;align-items:center;gap:20px;height:60px;flex:none;padding:0 18px;background:#0a0e15;border-bottom:1px solid #151c26">
    <div style="display:flex;align-items:center;gap:11px;min-width:0">
      <div style="width:11px;height:11px;border-radius:50%;background:#5ee9d8;box-shadow:0 0 14px #38d6c6,0 0 4px #fff;animation:br-brainpulse 2.6s ease-in-out infinite;flex:none"></div>
      <div style="line-height:1.1;min-width:0">
        <div style="font:700 14px/1 'Space Grotesk',var(--sans);letter-spacing:.14em;color:#e7edf3">SECOND BRAIN</div>
        <div style="font:500 10px/1.4 'IBM Plex Mono',var(--mono);color:#5b6776;letter-spacing:.1em;margin-top:3px">${active === 'jobs' ? 'JOB&nbsp;RUNNER' : 'PORTFOLIO'}</div>
      </div>
    </div>
    <nav style="display:flex;gap:2px;background:#0b1017;border:1px solid #1a232f;border-radius:10px;padding:3px;flex:none">
      ${tab('GRAPH', graphUrl, false)}
      ${tab('JOBS', './', active === 'jobs')}
      ${tab('PORTFOLIO', active === 'jobs' ? 'portfolio' : './portfolio', active === 'portfolio')}
    </nav>
    <div style="display:flex;align-items:center;gap:9px;margin-left:auto">
      <div style="display:inline-flex;align-items:center;gap:7px;background:#0e141d;border:1px solid #1a232f;border-radius:9px;padding:7px 11px">
        <span class="dot" style="width:7px;height:7px;background:${credsAllowed ? '#4ade9a' : '#f5b454'};box-shadow:0 0 7px ${credsAllowed ? '#4ade9a' : '#f5b454'}"></span>
        <span style="font:600 11.5px/1 'IBM Plex Mono',var(--mono);color:#93a0b0">${esc(host)}</span>
      </div>
      <button id="theme-btn" title="Toggle theme" onclick="toggleTheme()" style="width:36px;height:36px;border-radius:9px;background:#0e141d;border:1px solid #1a232f;color:#93a0b0;font-size:15px;cursor:pointer;display:flex;align-items:center;justify-content:center">☀</button>
    </div>
  </header>`;
  }

  const tab = (label: string, href: string, isActive: boolean): string =>
    isActive
      ? `<span style="padding:7px 13px;border-radius:7px;font:600 11px var(--mono);letter-spacing:.1em;background:var(--accent-soft);color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)">${label}</span>`
      : `<a href="${esc(href)}" style="padding:7px 13px;border-radius:7px;font:600 11px var(--mono);letter-spacing:.1em;color:var(--tx3);text-decoration:none">${label}</a>`;
  const nav = `<nav style="display:flex;gap:2px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:3px;flex:none">
      ${tab('JOBS', './', active === 'jobs')}
      ${tab('PORTFOLIO', active === 'jobs' ? 'portfolio' : './portfolio', active === 'portfolio')}
    </nav>`;

  const headerRight = `<div style="display:flex;align-items:center;gap:9px;margin-left:auto">
      <div style="display:inline-flex;align-items:center;gap:7px;background:var(--card);border:1px solid var(--line);border-radius:9px;padding:7px 11px;box-shadow:var(--shadow-sm)">
        <span class="dot" style="width:7px;height:7px;background:${credsAllowed ? 'var(--ok)' : 'var(--warn)'};box-shadow:0 0 7px ${credsAllowed ? 'var(--ok)' : 'var(--warn)'}"></span>
        <span style="font:600 11.5px/1 var(--mono);color:var(--tx2)">${esc(host)}</span>
      </div>
      <button id="theme-btn" title="Toggle theme" onclick="toggleTheme()" style="width:38px;height:38px;border-radius:9px;background:var(--card);border:1px solid var(--line);color:var(--tx2);font-size:15px;cursor:pointer;box-shadow:var(--shadow-sm);display:flex;align-items:center;justify-content:center">☀</button>
    </div>`;

  const identity = `<div style="position:relative;width:46px;height:46px;border-radius:13px;background:var(--card);border:1px solid var(--line);display:flex;align-items:center;justify-content:center;box-shadow:var(--shadow-sm);flex:none">
      <div style="position:absolute;inset:-1px;border-radius:13px;background:radial-gradient(circle at 50% 42%,var(--brain-glow),transparent 68%)"></div>
      <span style="font-size:24px;position:relative;filter:saturate(1.1)">🧠</span>
    </div>
    <div style="line-height:1.15;min-width:0">
      <div style="font:700 20px/1 var(--sans);letter-spacing:-.01em">brain-runner</div>
      <div style="font:500 11.5px/1.3 var(--mono);color:var(--tx3);margin-top:4px">self-hosted · scheduled AI jobs</div>
    </div>`;

  return `<div class="wrap" style="padding-bottom:0">
  <header style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
    ${identity}
    ${nav}
    ${headerRight}
  </header>
</div>`;
}

function renderPage(s: PageState): string {
  const h = health(s);
  const hln = h.level === 'bad' ? 'var(--badln)' : h.level === 'warn' ? 'var(--warnln)' : 'var(--okln)';
  const hbg = h.level === 'bad' ? 'var(--badbg)' : h.level === 'warn' ? 'var(--warnbg)' : 'var(--okbg)';
  const hcol = h.level === 'bad' ? 'var(--bad)' : h.level === 'warn' ? 'var(--warn)' : 'var(--ok)';
  const hicon =
    h.level === 'bad'
      ? '<span class="dot" style="width:8px;height:8px;background:var(--bad);animation:br-pulse 1.4s ease-in-out infinite"></span>'
      : h.level === 'warn'
        ? '<span style="font-size:15px;font-weight:700;color:var(--warn)">!</span>'
        : '<span style="font-size:15px;font-weight:700;color:var(--ok)">✓</span>';

  // Produced notes, newest first. With OBSIDIAN_VAULT_NAME set they open straight in Obsidian.
  const noteLink = (p: string): string => {
    const name = esc(p.split('/').pop()?.replace(/\.md$/, '') ?? p);
    if (!s.vaultName) return `<span title="${esc(p)}" style="font:500 12.5px/1.4 var(--sans);word-break:break-word">${name}</span>`;
    const href = `obsidian://open?vault=${encodeURIComponent(s.vaultName)}&file=${encodeURIComponent(p.replace(/\.md$/, ''))}`;
    return `<a href="${esc(href)}" title="${esc(p)}" style="font:500 12.5px/1.4 var(--sans);word-break:break-word">${name}<span style="color:var(--tx3);margin-left:6px;font-size:11px">↗</span></a>`;
  };
  const noteRows = s.runs.flatMap((r) => r.notes.map((path) => ({ job: r.job, at: r.at, path })));
  const totalItems = s.jobs.reduce((n, j) => n + j.totalItems, 0);
  const notesMeta = noteRows.length
    ? `${noteRows.length} of ${totalItems} · newest first`
    : 'run history';
  const notesBody = noteRows.length
    ? `<div class="jobhead notehead">
        <div class="th">Run</div><div class="th">Job</div><div class="th">Note</div>
      </div>` +
      noteRows
        .map(
          (n) => `<div class="noterow">
        <div class="ncell" data-l="Run" style="font:500 11.5px/1.3 var(--mono);color:var(--tx2)">${esc(localTs(n.at))}</div>
        <div class="ncell" data-l="Job" style="font:500 12px/1.3 var(--sans);color:var(--tx2)">${esc(n.job)}</div>
        <div class="ncell" data-l="Note" style="min-width:0">${noteLink(n.path)}</div>
      </div>`,
        )
        .join('')
    : `<div style="padding:34px 20px;text-align:center">
        <div style="font:600 13.5px/1.3 var(--sans);color:var(--tx2)">No notes yet</div>
        <div style="font:500 12px/1.5 var(--sans);color:var(--tx3);margin-top:5px">Notes appear here after the first successful run.</div>
      </div>`;

  // Claude card body
  const c = s.claude;
  const cWarn = c.signedIn && (c.expired || (!c.hasRefresh && c.daysLeft !== null && c.daysLeft <= 14));
  const cExpText = c.expired
    ? c.hasRefresh
      ? 'Access token expired — each run refreshes it; if jobs report "Not signed in", the refresh is being refused and you need to sign in again.'
      : 'Token expired — sign in again.'
    : c.hasRefresh
      ? 'Session auto-refreshes before each run.'
      : c.daysLeft !== null
        ? cWarn
          ? `Expires in ${c.daysLeft} day(s) — reconnect soon to avoid interruption.`
          : `Token expires in ${c.daysLeft} day(s).`
        : 'Long-lived token (~1 year from issue).';
  const guarded = s.credsAllowed ? '' : ' guarded';
  const guardNote = s.credsAllowed ? '' : `<div class="guard">${GUARD_TEXT}</div>`;

  const claudeBody = c.signedIn
    ? `<div>
        <div class="banner ${cWarn ? 'b-warn' : 'b-ok'}">
          <span style="font-size:14px;font-weight:700;color:${cWarn ? 'var(--warn)' : 'var(--ok)'};line-height:1.3">${cWarn ? '!' : '✓'}</span>
          <div style="min-width:0">
            <div style="font:600 12.5px/1.4 var(--sans)">Signed in <span style="color:var(--tx2);font-weight:500">since ${esc(c.obtainedAt.slice(0, 10))}</span></div>
            <div style="font:500 11.5px/1.45 var(--sans);color:${cWarn ? 'var(--warn)' : 'var(--tx2)'};margin-top:3px">${esc(cExpText)}</div>
          </div>
        </div>
        <button class="ghost" style="margin-top:11px" onclick="post('auth/claude/signout').then(refresh)">Sign out</button>
      </div>`
    : `<div id="c-out">
        <p style="font:500 12.5px/1.55 var(--sans);color:var(--tx2);margin:0 0 13px">Connect your Claude subscription so scheduled jobs can summarize on your behalf. The session auto-refreshes before each run.</p>
        <button class="cta" onclick="claudeStart()"${s.credsAllowed ? '' : ' disabled style="opacity:.42;cursor:default;filter:saturate(.4)"'}>Sign in with Claude</button>
        ${guardNote}
      </div>
      <div id="c-s1" class="hidden">
        <div class="steps"><span class="stepnum">1</span>OPEN &amp; AUTHORIZE<span class="stepline"></span><span style="opacity:.5">2 · PASTE CODE</span></div>
        <p style="font:500 12.5px/1.55 var(--sans);color:var(--tx2);margin:0 0 11px">Open this link on any device signed in to claude.ai and approve access:</p>
        <a id="c-link" href="#" target="_blank" rel="noreferrer" class="steplink">🔗 <span id="c-url" style="min-width:0"></span><span style="margin-left:auto;flex:none">↗</span></a>
        <button class="cta" style="margin-top:12px" onclick="claudeToStep2()">I&#8217;ve authorized — enter code</button>
      </div>
      <div id="c-s2" class="hidden">
        <div class="steps"><span style="opacity:.5">1 · AUTHORIZED</span><span class="stepline"></span><span class="stepnum">2</span>PASTE CODE</div>
        <p style="font:500 12.5px/1.55 var(--sans);color:var(--tx2);margin:0 0 10px">Paste the one-time code Anthropic displayed after you approved:</p>
        <input id="c-code" class="input" placeholder="paste code" autocomplete="off">
        <div style="display:flex;gap:8px;margin-top:10px">
          <button class="cta" style="flex:1" onclick="claudeCode()">Finish sign-in</button>
          <button class="ghost" style="padding:9px 13px" onclick="refresh()">Cancel</button>
        </div>
      </div>
      <div id="c-msg" class="msg"></div>`;

  // Instagram card body
  const ig = s.ig;
  const igChecked = Boolean(ig.checkedAt);
  const igDot = ig.ok ? 'var(--ok)' : igChecked ? 'var(--bad)' : 'var(--tx3)';
  const igBg = ig.ok ? 'var(--okbg)' : igChecked ? 'var(--badbg)' : 'var(--inset)';
  const igLn = ig.ok ? 'var(--okln)' : igChecked ? 'var(--badln)' : 'var(--line)';
  const igTitle = ig.ok
    ? `Session alive${ig.username ? ` as @${esc(ig.username)}` : ''}`
    : `No valid session${igChecked ? '' : ' (not checked yet)'}`;

  const igBody = ig.ok
    ? `<button class="ghost" style="margin-top:11px" onclick="post('auth/ig/forget').then(refresh)">Forget session</button>`
    : `<div id="ig-err" class="banner b-bad hidden" style="margin-top:11px">
        <span style="color:var(--bad);font-weight:700;font-size:13px;line-height:1.3">!</span>
        <div id="ig-err-msg" style="font:500 12px/1.45 var(--sans);color:var(--bad)"></div>
      </div>
      <div id="ig-form-wrap" style="margin-top:12px">
        <div class="${guarded.trim()}">
          <div style="display:flex;flex-direction:column;gap:8px">
            <input id="ig-user" class="input" placeholder="username" autocomplete="off">
            <input id="ig-pass" class="input" type="password" placeholder="password" autocomplete="off">
            <button class="cta" onclick="igLogin()">Sign in</button>
          </div>
        </div>
        ${guardNote}
      </div>
      <div id="ig-code-wrap" class="hidden" style="margin-top:12px">
        <div class="banner b-warn" style="margin-bottom:11px">
          <span style="color:var(--warn);font-weight:700;font-size:13px;line-height:1.3">!</span>
          <div id="ig-code-msg" style="font:500 12px/1.45 var(--sans);color:var(--tx2)"></div>
        </div>
        <div style="display:flex;gap:8px">
          <input id="ig-code" class="input" inputmode="numeric" placeholder="6-digit code" style="letter-spacing:.3em;font-family:var(--mono)">
          <button class="btn" style="padding:0 15px" onclick="igCode()">Verify</button>
        </div>
        <button style="margin-top:9px;background:none;border:0;padding:0;cursor:pointer;font:600 11.5px var(--sans);color:var(--tx3)" onclick="igStartOver()">← Start over</button>
      </div>`;

  const jobsHtml = s.jobs.map((j) => jobRow(j, spendLine(s.spend30[j.id]))).join('');

  const header = pageHeader(s.host, s.credsAllowed, s.graphUrl, 'jobs');

  return PAGE_HEAD('brain-runner') + header + `
<div class="wrap">

  <div style="display:flex;background:${hbg};border:1px solid ${hln};border-radius:12px;padding:14px 16px${h.level === 'bad' ? ';animation:br-ring 1.8s ease-out infinite' : ''}">
    <div style="display:flex;align-items:center;gap:13px;flex:1;min-width:0">
      <span style="width:30px;height:30px;border-radius:9px;flex:none;display:flex;align-items:center;justify-content:center;background:var(--card);border:1px solid ${hln}">${hicon}</span>
      <div style="min-width:0;flex:1">
        <div style="font:700 14.5px/1.25 var(--sans);color:${hcol}">${esc(h.title)}</div>
        <div style="font:500 12.5px/1.4 var(--sans);color:var(--tx2);margin-top:2px">${esc(h.detail)}</div>
      </div>
      ${h.pushSent ? '<span style="flex:none;font:600 10.5px/1 var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--bad);background:var(--badbg);border:1px solid var(--badln);border-radius:20px;padding:5px 10px">push sent</span>' : ''}
    </div>
  </div>

  <section>
    <div class="sechead"><h2>Jobs</h2><span class="secmeta">${s.jobs.length} scheduled</span></div>
    <div class="card">
      <div class="jobhead">
        <div class="th">Job</div><div class="th">Last result</div><div class="th">Last run</div><div class="th">Next run</div><div class="th" style="text-align:right">Items</div><div></div>
      </div>
      ${jobsHtml}
    </div>
  </section>

  <section>
    <div class="sechead"><h2>Produced notes</h2><span class="secmeta">${esc(notesMeta)}</span></div>
    <div class="card">${notesBody}</div>
    ${noteRows.length && !s.vaultName ? '<p style="font:500 11px/1.5 var(--sans);color:var(--tx3)">Set OBSIDIAN_VAULT_NAME to make these open directly in Obsidian.</p>' : ''}
  </section>

  <div class="cols2">

    <section class="panel" id="claude-account">
      <div class="cardhead">
        <span style="width:9px;height:9px;border-radius:2.5px;background:#d97757;box-shadow:0 0 0 4px rgba(217,119,87,.14);flex:none"></span>
        <h2>Claude account</h2>
        <span class="cardtag">subscription auth</span>
      </div>
      ${claudeBody}
      <div class="fallback">
        <button id="c-fb-btn" class="fbbtn" onclick="toggleFb('c-fb')"><span class="caret">▸</span>MANUAL SETUP-TOKEN FALLBACK</button>
        <div id="c-fb" class="fbbody hidden">
          <p class="fbhint">Run <code>claude setup-token</code> on any machine and paste the token here.</p>
          <div class="${guarded.trim()}">
            <div style="display:flex;gap:8px">
              <input id="c-token" class="input" type="password" placeholder="sk-ant-oat01-…" style="font-family:var(--mono)">
              <button class="btn" style="padding:0 14px" onclick="claudeToken()">Save</button>
            </div>
          </div>
          ${guardNote}
        </div>
      </div>
    </section>

    <section class="panel" id="instagram-account">
      <div class="cardhead">
        <span style="width:9px;height:9px;border-radius:50%;background:#e1306c;box-shadow:0 0 0 4px rgba(225,48,108,.14);flex:none"></span>
        <h2>Instagram account</h2>
        <span class="cardtag">reels source</span>
      </div>
      <div style="display:flex;align-items:center;gap:10px;background:${igBg};border:1px solid ${igLn};border-radius:10px;padding:10px 12px">
        <span class="dot" style="background:${igDot}"></span>
        <div style="min-width:0;flex:1">
          <div style="font:600 12.5px/1.35 var(--sans)">${igTitle}</div>
          ${ig.checkedAt ? `<div style="font:500 11px/1.3 var(--mono);color:var(--tx3);margin-top:3px">checked ${esc(localTs(ig.checkedAt))}</div>` : ''}
        </div>
        <button class="ghost" style="flex:none;padding:6px 12px;font-size:11.5px;color:var(--tx)" onclick="post('auth/ig/check').then(refresh)">Check now</button>
      </div>
      ${igBody}
      <div class="fallback">
        <button id="ig-fb-btn" class="fbbtn" onclick="toggleFb('ig-fb')"><span class="caret">▸</span>PASTE SESSIONID COOKIE</button>
        <div id="ig-fb" class="fbbody hidden">
          <p class="fbhint">Copy the <code>sessionid</code> cookie from a logged-in browser.</p>
          <div class="${guarded.trim()}">
            <div style="display:flex;gap:8px">
              <input id="ig-sessionid" class="input" type="password" placeholder="sessionid cookie value" style="font-family:var(--mono)">
              <button class="btn" style="padding:0 14px" onclick="igCookie()">Use</button>
            </div>
          </div>
          ${guardNote}
        </div>
      </div>
    </section>
  </div>

  <div style="text-align:center;margin-top:26px;font:500 11px/1.5 var(--mono);color:var(--tx3)">brain-runner · server-rendered · ${esc(s.host)}</div>
</div>

<script>
const $=id=>document.getElementById(id);
const post=(url,body)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-SB-Action':'1'},body:JSON.stringify(body||{})}).then(r=>r.json());
const refresh=()=>location.reload();
const show=(id,on)=>$(id)&&$(id).classList.toggle('hidden',!on);
function setGlyph(){var b=$('theme-btn');if(b)b.textContent=document.documentElement.getAttribute('data-theme')==='dark'?'☀':'☾'}
function toggleTheme(){var r=document.documentElement,t=r.getAttribute('data-theme')==='dark'?'light':'dark';r.setAttribute('data-theme',t);try{localStorage.setItem('br-theme',t)}catch(e){}setGlyph()}
function toggleFb(id){$(id).classList.toggle('hidden');$(id+'-btn').classList.toggle('open')}
function cmsg(m){if($('c-msg'))$('c-msg').textContent=m||'failed'}
async function claudeStart(){var r=await post('auth/claude/start');if(r.url){$('c-link').href=r.url;$('c-url').textContent=r.url;show('c-out',false);show('c-s1',true)}else cmsg(r.error)}
function claudeToStep2(){show('c-s1',false);show('c-s2',true)}
async function claudeCode(){var r=await post('auth/claude/code',{code:$('c-code').value});$('c-code').value='';if(r.ok)refresh();else cmsg(r.error)}
async function claudeToken(){var r=await post('auth/claude/token',{token:$('c-token').value});$('c-token').value='';if(r.ok)refresh();else cmsg(r.error)}
function igHandle(r){if($('ig-pass'))$('ig-pass').value='';
  if(r.status==='ok')refresh();
  else if(r.status==='code_required'){show('ig-form-wrap',false);show('ig-err',false);show('ig-code-wrap',true);$('ig-code-msg').textContent=r.kind==='2fa'?'Two-factor is on. Enter the code from your authenticator app.':'Instagram sent you a security code by email / SMS. Enter it to continue.'}
  else{show('ig-err',true);$('ig-err-msg').textContent=(r.message||r.error)||'Sign-in failed.'}}
async function igLogin(){igHandle(await post('auth/ig/login',{username:$('ig-user').value,password:$('ig-pass').value}))}
async function igCookie(){var v=$('ig-sessionid').value;$('ig-sessionid').value='';igHandle(await post('auth/ig/login',{sessionid:v}))}
async function igCode(){igHandle(await post('auth/ig/code',{code:$('ig-code').value}))}
function igStartOver(){show('ig-code-wrap',false);show('ig-form-wrap',true)}
setGlyph();
</script>
</body></html>`;
}

// --- Portfolio page --------------------------------------------------------------------

/** One candidate listing for an ISIN — Yahoo search, or the Boursorama/Morningstar standby. */
interface LookupResult {
  symbol: string;
  name: string;
  exchange: string;
  type: string;
}

interface PortfolioPageState {
  host: string;
  graphUrl?: string | undefined;
  credsAllowed: boolean;
  instruments: Instrument[];
  transactions: Transaction[];
  accounts: AccountView[];
  positions: PositionView[];
  /** One line per account (or a single "Portfolio" line when none exist yet). */
  series: ChartSeries[];
  /** Latest audit's "Resume executif" (section 1) — rendered under the value chart. */
  summary?: { date: string; text: string } | undefined;
  /** Pretty-printed {profile, reddit_subs, news_rss} for the settings textarea. */
  settingsJson: string;
}

/** One plotted line: an envelope's value over time (or the whole portfolio when there are none). */
interface ChartSeries {
  label: string;
  /** CSS color, taken from the validated categorical slots by stable account order. */
  color: string;
  points: ValuePoint[];
  /** Net money in on the same dates — drawn dashed, same hue: the baseline value is read against. */
  invested: ValuePoint[];
}

/**
 * Hand-rolled multi-series SVG line chart — no chart lib, the page stays self-contained.
 *
 * One line per account, so each envelope's trajectory is legible on its own instead of being summed
 * into an average that describes none of them. The x scale is the UNION of every series' snapshot
 * dates: accounts are priced on different days (a listed ETF daily, an FCPR quarterly), and a series
 * simply has no vertex on a day it wasn't priced.
 */
function chartSvg(all: ChartSeries[]): string {
  const dates = [...new Set(all.flatMap((s) => s.points.map((p) => p.date)))].sort();
  const series = all.filter((s) => s.points.length > 0);
  const everything = series.flatMap((s) => [...s.points, ...s.invested]);
  if (dates.length < 2 || series.length === 0) {
    return `<div style="padding:34px 20px;text-align:center">
      <div style="font:600 13.5px/1.3 var(--sans);color:var(--tx2)">Not enough history yet</div>
      <div style="font:500 12px/1.5 var(--sans);color:var(--tx3);margin-top:5px">The value chart appears once quotes have been snapshotted on two different days.</div>
    </div>`;
  }
  const W = 720, H = 210, L = 68, R = 18, T = 16, B = 30;
  const totals = everything.map((p) => p.total);
  const vMin = Math.min(...totals), vMax = Math.max(...totals);
  const pad = (vMax - vMin) * 0.1 || Math.max(1, vMax * 0.02);
  const lo = vMin - pad, hi = vMax + pad;
  const at = new Map(dates.map((d, i) => [d, i]));
  const x = (d: string): number => L + ((at.get(d) ?? 0) * (W - L - R)) / (dates.length - 1);
  const y = (v: number): number => T + ((hi - v) * (H - T - B)) / (hi - lo);
  const grid = [vMin, (vMin + vMax) / 2, vMax]
    .map(
      (v) => `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="var(--line)" stroke-dasharray="3 4"/>
    <text x="${L - 8}" y="${(y(v) + 3.5).toFixed(1)}" text-anchor="end" font-size="10" font-family="ui-monospace,monospace" fill="var(--tx3)">${Math.round(v).toLocaleString('en-US')}</text>`,
    )
    .join('');
  const lines = series
    .map((s) => {
      const pts = s.points.map((p) => `${x(p.date).toFixed(1)},${y(p.total).toFixed(1)}`);
      const last = s.points[s.points.length - 1]!;
      const inv = s.invested.map((p) => `${x(p.date).toFixed(1)},${y(p.total).toFixed(1)}`);
      // Dashed, thinner, recessive: a reference the solid value line is read against, not a rival.
      const baseline = inv.length
        ? `<polyline points="${inv.join(' ')}" fill="none" stroke="${s.color}" stroke-width="1.5" stroke-dasharray="4 4" opacity=".5" stroke-linejoin="round"/>`
        : '';
      return `${baseline}<polyline points="${pts.join(' ')}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${x(last.date).toFixed(1)}" cy="${y(last.total).toFixed(1)}" r="3.5" fill="${s.color}" stroke="var(--card)" stroke-width="2"/>`;
    })
    .join('');
  // Crosshair payload: per-series value/invested keyed by date, read by the hover script — one
  // tooltip listing every line at the snapped date replaces the old per-vertex native <title>s.
  const data = esc(
    JSON.stringify({
      W, L, R, dates,
      series: series.map((s) => ({
        label: s.label,
        color: s.color,
        v: Object.fromEntries(s.points.map((p) => [p.date, p.total])),
        i: Object.fromEntries(s.invested.map((p) => [p.date, p.total])),
      })),
    }),
  );
  // Legend carries the identity AND the latest number — never colour alone, and it doubles as the
  // visible labelling that the light-mode slots need to clear their contrast warning.
  const key = `<span style="font:500 11px/1.4 var(--sans);color:var(--tx3);white-space:nowrap">
    <svg width="16" height="8" style="vertical-align:-1px"><line x1="0" y1="4" x2="16" y2="4" stroke="var(--tx3)" stroke-width="2"/></svg> value
    <svg width="16" height="8" style="vertical-align:-1px;margin-left:6px"><line x1="0" y1="4" x2="16" y2="4" stroke="var(--tx3)" stroke-width="1.5" stroke-dasharray="4 4"/></svg> invested</span>`;
  const legend =
    series.length > 0
      ? `<div style="display:flex;flex-wrap:wrap;gap:6px 16px;padding:2px 8px 10px;align-items:center">${key}${series
          .map((s) => {
            const last = s.points[s.points.length - 1]!;
            return `<span style="display:inline-flex;align-items:center;gap:6px;font:500 11.5px/1.4 var(--sans);color:var(--tx2)">
            <span style="width:9px;height:9px;border-radius:50%;background:${s.color};flex:none"></span>
            ${esc(s.label)} <span style="font-family:var(--mono);color:var(--tx3)">${eur(last.total)}</span></span>`;
          })
          .join('')}</div>`
      : '';
  return `<div class="scroll" style="position:relative;padding:10px 6px 4px"><svg id="vchart" data-c="${data}" tabindex="0" viewBox="0 0 ${W} ${H}" style="width:100%;min-width:560px;height:auto;display:block;outline:none" role="img" aria-label="Value over time, one line per account">
    ${grid}
    ${lines}
    <g id="xh" style="display:none" pointer-events="none"><line x1="0" x2="0" y1="${T}" y2="${H - B}" stroke="var(--tx3)" stroke-width="1" stroke-dasharray="2 3"/></g>
    <text x="${L}" y="${H - 8}" font-size="10" font-family="ui-monospace,monospace" fill="var(--tx3)">${esc(dates[0]!)}</text>
    <text x="${W - R}" y="${H - 8}" text-anchor="end" font-size="10" font-family="ui-monospace,monospace" fill="var(--tx3)">${esc(dates[dates.length - 1]!)}</text>
  </svg><div id="xh-tip" style="display:none;position:absolute;top:14px;left:0;pointer-events:none;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font:500 11px/1.8 var(--sans);color:var(--tx3);box-shadow:0 4px 14px rgba(0,0,0,.15);white-space:nowrap"></div></div>${legend}`;
}

function renderPortfolioPage(s: PortfolioPageState): string {
  const header = pageHeader(s.host, s.credsAllowed, s.graphUrl, 'portfolio');
  const today = new Date().toISOString().slice(0, 10);

  const held = s.positions.filter((p) => p.detenu);
  const totalValue = held.reduce((n, p) => n + (p.value ?? 0), 0);
  const totalPnl = held.reduce((n, p) => n + (p.pnl ?? 0), 0);
  // Newest priced day across every series, and how many distinct days the chart spans.
  const days = [...new Set(s.series.flatMap((x) => x.points.map((p) => p.date)))].sort();
  const lastDay = days[days.length - 1];

  const pnlCell = (pnl: number | null, pct: number | null, extra = ''): string => {
    if (pnl === null) return '<td class="num" style="color:var(--tx3)">—</td>';
    const col = pnl >= 0 ? 'var(--ok)' : 'var(--bad)';
    const pctTxt = pct !== null ? ` <span style="color:var(--tx3)">(${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)</span>` : '';
    return `<td class="num" style="color:${col}">${pnl >= 0 ? '+' : ''}${eur(pnl)}${pctTxt}${extra}</td>`;
  };

  const accountLabel = new Map(s.accounts.map((a) => [a.id, a.label]));

  // ▲/▼ beside an account's P&L: latent (value − invested) change between its last two snapshot
  // days, read off the chart series. Latent, not value: a versement moves value and invested
  // equally, so fresh money never fakes an ▲.
  const latentTrend = new Map<string, string>();
  for (const x of s.series) {
    if (x.points.length < 2) continue;
    const investedAt = new Map(x.invested.map((p) => [p.date, p.total]));
    const latent = x.points.map((p) => p.total - (investedAt.get(p.date) ?? 0));
    const d = latent[latent.length - 1]! - latent[latent.length - 2]!;
    if (d === 0) continue;
    latentTrend.set(
      x.label,
      ` <span title="latent ${d > 0 ? '+' : ''}${eur(d)} since previous snapshot" style="color:${d > 0 ? 'var(--ok)' : 'var(--bad)'}">${d > 0 ? '▲' : '▼'}</span>`,
    );
  }

  const accountRows = s.accounts
    .slice()
    .sort((a, b) => b.value - a.value)
    .map(
      (a) => `<tr>
      <td><a href="?account=${encodeURIComponent(a.id)}" style="color:var(--accent);text-decoration:none">${esc(a.label)}</a>${
        a.managed
          ? ' <span style="font:600 9.5px/1 var(--mono);letter-spacing:.06em;color:var(--tx3);border:1px solid var(--line);border-radius:8px;padding:2px 6px;vertical-align:middle">PILOTÉ</span>'
          : ''
      }</td>
      <td style="color:var(--tx3)">${esc(a.kind) || '—'}</td>
      <td class="num">${a.lines}</td>
      <td class="num">${eur(a.value)}</td>
      <td class="num">${a.invested ? eur(a.invested) : '<span style="color:var(--tx3)">—</span>'}</td>
      ${pnlCell(a.pnl, a.pnlPct, latentTrend.get(a.label) ?? '')}
      <td class="num"><button class="btn" style="padding:2px 9px" title="Edit in the form below" data-acc="${esc(JSON.stringify(a))}" onclick="editAcc(this)">✎</button></td>
    </tr>`,
    )
    .join('');

  const positionRows = s.positions
    .slice()
    .sort(
      (a, b) =>
        a.account.localeCompare(b.account) ||
        Number(b.detenu) - Number(a.detenu) ||
        (b.value ?? 0) - (a.value ?? 0),
    )
    .map((p) => {
      const instr = s.instruments.find((i) => i.ticker === p.ticker);
      const watchTag = instr?.watch
        ? ' <span style="font:600 9.5px/1 var(--mono);letter-spacing:.06em;color:var(--warn);background:var(--warnbg);border:1px solid var(--warnln);border-radius:8px;padding:2px 6px;vertical-align:middle">PISTE</span>'
        : '';
      return `<tr>
      <td style="font:600 12.5px var(--mono)">${esc(p.ticker)}${watchTag}</td>
      <td style="min-width:0"><div>${esc(p.name)}</div>${instr?.role ? `<div style="font:500 11px/1.3 var(--sans);color:var(--tx3);margin-top:2px">${esc(instr.role)}</div>` : ''}</td>
      <td>${esc(accountLabel.get(p.account) ?? '') || '<span style="color:var(--tx3)">—</span>'}</td>
      <td>${esc(p.bucket) || '<span style="color:var(--tx3)">—</span>'}</td>
      <td class="num">${p.detenu ? p.quantity : '—'}</td>
      <td class="num">${p.pru !== null ? eur(p.pru) : '—'}</td>
      <td class="num">${p.latestPrice !== null ? `${eur(p.latestPrice)} <span style="color:var(--tx3)">${esc(p.latestPriceDate ?? '')}</span>` : '—'}</td>
      <td class="num">${p.value !== null ? eur(p.value) : '—'}</td>
      ${pnlCell(p.pnl, p.pnlPct)}
      <td class="num"><button class="btn" style="padding:2px 9px" title="Edit this instrument (file it under an account, fix its symbol…)" data-instr="${esc(
        JSON.stringify(instr ?? { ticker: p.ticker, name: p.name }),
      )}" onclick="editInstr(this)">✎</button></td>
    </tr>`;
    })
    .join('');

  const txRows = s.transactions
    .slice()
    .reverse()
    .map(
      (t) => `<tr>
      <td style="font:500 12px var(--mono);color:var(--tx2)">${esc(t.at)}</td>
      <td><span style="font:600 11px/1 var(--mono);letter-spacing:.05em;color:${t.side === 'buy' ? 'var(--ok)' : 'var(--bad)'}">${t.side.toUpperCase()}</span></td>
      <td style="font:600 12.5px var(--mono)">${esc(t.ticker)}</td>
      <td class="num">${t.quantity}</td>
      <td class="num">${eur(t.unitPrice)}</td>
      <td class="num">${t.fees ? eur(t.fees) : '—'}</td>
      <td style="color:var(--tx3)">${esc(t.note)}</td>
      <td class="num"><button class="btn" style="padding:2px 9px" title="Edit in the form above" data-tx="${esc(JSON.stringify(t))}" onclick="editTx(this)">✎</button></td>
    </tr>`,
    )
    .join('');

  // Grouped by envelope: a transaction inherits its account from the instrument, so the picker is
  // where that link has to be legible — otherwise two same-fund lines are indistinguishable.
  const option = (i: Instrument): string =>
    `<option value="${esc(i.ticker)}">${esc(i.ticker)} — ${esc(i.name)}</option>`;
  const grouped = s.accounts
    .map((a) => {
      const lines = s.instruments.filter((i) => (i.account ?? '') === a.id);
      return lines.length ? `<optgroup label="${esc(a.label)}">${lines.map(option).join('')}</optgroup>` : '';
    })
    .join('');
  const loose = s.instruments.filter((i) => !s.accounts.some((a) => a.id === (i.account ?? '')));
  const tickerOptions =
    grouped + (loose.length ? `<optgroup label="No account">${loose.map(option).join('')}</optgroup>` : '');
  const accountOptions = s.accounts
    .map((a) => `<option value="${esc(a.id)}">${esc(a.label)}</option>`)
    .join('');
  const bucketOptions = [...new Set(s.instruments.map((i) => i.bucket).filter(Boolean))]
    .map((b) => `<option value="${esc(b)}"></option>`)
    .join('');

  return PAGE_HEAD('brain-runner · portfolio') + header + `
<div class="wrap">

  <section>
    <div class="sechead"><h2>Portfolio value</h2><span class="secmeta">${
      lastDay ? `${eur(totalValue)} on ${esc(lastDay)} · ${days.length} snapshot days` : 'from daily quote snapshots'
    }</span></div>
    <div class="card">${chartSvg(s.series)}</div>
    ${s.summary ? `<div class="card" style="margin-top:10px;padding:13px 18px">
      <div style="font:600 10.5px/1 var(--sans);letter-spacing:.07em;text-transform:uppercase;color:var(--tx3)">Audit summary · ${esc(s.summary.date)}</div>
      <div style="font:500 12.5px/1.65 var(--sans);color:var(--tx2);margin-top:7px;white-space:pre-line">${esc(s.summary.text)}</div>
    </div>` : ''}
  </section>

  <section>
    <div class="sechead"><h2>Accounts</h2><span class="secmeta">${
      s.accounts.length ? `${s.accounts.length} envelopes · click one to scope the chart` : 'PEA, CTO, assurance vie, PER…'
    } · <a href="#account-form" style="color:var(--accent);text-decoration:none">+ new</a></span></div>
    <div class="card scroll">${
      s.accounts.length
        ? `<table class="grid"><thead><tr>
            <th>Account</th><th>Kind</th><th class="num">Lines</th><th class="num">Value</th><th class="num">Invested</th><th class="num">P&amp;L</th><th></th>
          </tr></thead><tbody>${accountRows}</tbody></table>`
        : `<div style="padding:30px 20px;text-align:center">
            <div style="font:600 13.5px/1.3 var(--sans);color:var(--tx2)">No accounts yet</div>
            <div style="font:500 12px/1.5 var(--sans);color:var(--tx3);margin-top:5px">Instruments work without one; create accounts to group them and track apports per envelope.</div>
          </div>`
    }</div>
    <div class="panel" id="account-form" style="margin-top:10px">
      <div class="cardhead"><h2>Add / edit account</h2><span class="cardtag">upsert by id</span></div>
      <div class="formgrid">
        <div class="field"><label>Id</label><input id="ac-id" class="input" placeholder="per-insurer" style="font-family:var(--mono)"></div>
        <div class="field"><label>Label</label><input id="ac-label" class="input" placeholder="Insurer Retirement PER"></div>
        <div class="field"><label>Kind</label><input id="ac-kind" class="input" placeholder="pea, cto, av, per…"></div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;margin-top:11px;font:500 12px var(--sans);color:var(--tx2)">
        <input id="ac-managed" type="checkbox"> Gestion pilotée (the audit won't advise line-by-line arbitrages you can't execute)
      </label>
      <button class="cta" style="margin-top:12px" onclick="addAcc()">Save account</button>
      <div id="ac-msg" class="msg"></div>
    </div>
  </section>

  <section>
    <div class="sechead"><h2>Positions</h2><span class="secmeta">${held.length} held · ${eur(totalValue)} · P&amp;L ${totalPnl >= 0 ? '+' : ''}${eur(totalPnl)}</span></div>
    <div class="card scroll">${
      s.positions.length
        ? `<table class="grid"><thead><tr>
            <th>Ticker</th><th>Name</th><th>Account</th><th>Bucket</th><th class="num">Qty</th><th class="num">PRU</th><th class="num">Last price</th><th class="num">Value</th><th class="num">P&amp;L</th><th></th>
          </tr></thead><tbody>${positionRows}</tbody></table>`
        : `<div style="padding:34px 20px;text-align:center">
            <div style="font:600 13.5px/1.3 var(--sans);color:var(--tx2)">No instruments yet</div>
            <div style="font:500 12px/1.5 var(--sans);color:var(--tx3);margin-top:5px">Add an instrument below, then record your opening buys.</div>
          </div>`
    }</div>
  </section>

  <div class="cols2">
    <section class="panel">
      <div class="cardhead"><h2>Record a transaction</h2><span class="cardtag">ledger entry</span></div>
      <div class="formgrid">
        <div class="field"><label>Date</label><input id="tx-at" class="input" type="date" value="${today}" onchange="fillPrice()"></div>
        <div class="field"><label>Instrument</label><select id="tx-ticker" class="input" onchange="fillPrice()">${tickerOptions || '<option value="">— add one first —</option>'}</select></div>
        <div class="field"><label>Side</label><select id="tx-side" class="input"><option value="buy">Buy</option><option value="sell">Sell</option></select></div>
        <div class="field"><label>Quantity</label><input id="tx-qty" class="input" type="number" min="0" step="any" placeholder="10"></div>
        <div class="field"><label>Unit price €</label><input id="tx-price" class="input" type="number" min="0" step="any" placeholder="auto"><span id="tx-price-hint" style="font:500 10.5px/1.3 var(--mono);color:var(--tx3)"></span></div>
        <div class="field"><label>Fees €</label><input id="tx-fees" class="input" type="number" min="0" step="any" placeholder="0"></div>
      </div>
      <div class="field" style="margin-top:10px"><label>Note (optional)</label><input id="tx-note" class="input" placeholder="ex: renforcement mensuel"></div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button id="tx-btn" class="cta" onclick="addTx()">Add transaction</button>
        <button id="tx-cancel" class="btn hidden" onclick="refresh()">Cancel edit</button>
      </div>
      <div id="tx-msg" class="msg"></div>
    </section>

    <section class="panel">
      <div class="cardhead"><h2>Add / edit instrument</h2><span class="cardtag">by ISIN · upsert by ticker</span></div>
      <div class="field"><label>ISIN</label>
        <div style="display:flex;gap:8px">
          <input id="in-isin" class="input" placeholder="FR0011871128" style="font-family:var(--mono)">
          <button class="btn" style="padding:0 15px;flex:none" onclick="lookupIsin()">Fetch</button>
        </div>
      </div>
      <div id="in-found" class="banner b-ok hidden" style="margin-top:11px">
        <span style="font-size:14px;font-weight:700;color:var(--ok);line-height:1.3">✓</span>
        <div style="min-width:0">
          <div id="in-found-name" style="font:600 12.5px/1.4 var(--sans)"></div>
          <div id="in-found-sym" style="font:500 11.5px/1.4 var(--mono);color:var(--tx2);margin-top:2px"></div>
        </div>
      </div>
      <div id="in-match-wrap" class="field hidden" style="margin-top:10px"><label>Listing (Paris first)</label><select id="in-match" class="input" onchange="fillMatch(this.value)"></select></div>
      <div class="formgrid" style="margin-top:10px">
        <div class="field"><label>Account</label><select id="in-account" class="input"><option value="">— unassigned —</option>${accountOptions}</select></div>
        <div class="field"><label>Bucket (optional grouping)</label><input id="in-bucket" class="input" list="bucket-list" placeholder="ex: US, Europe, Tech…"><datalist id="bucket-list">${bucketOptions}</datalist></div>
        <div class="field"><label>Role (optional)</label><input id="in-role" class="input" placeholder="ex: coeur, satellite…"></div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;margin-top:11px;font:500 12px var(--sans);color:var(--tx2)">
        <input id="in-watch" type="checkbox"> Watchlist only (a "piste" — never held, still audited)
      </label>
      <button class="cta" style="margin-top:12px" onclick="addInstr()">Save instrument</button>
      <div id="in-msg" class="msg"></div>
      <div class="fallback">
        <button id="in-fb-btn" class="fbbtn" onclick="toggleFb('in-fb')"><span class="caret">▸</span>MANUAL ENTRY (LOOKUP DOWN)</button>
        <div id="in-fb" class="fbbody hidden">
          <p class="fbhint">Only when the ISIN lookup is unreachable: enter the listing yourself. Filled fields here override the fetched ones.</p>
          <div class="formgrid">
            <div class="field"><label>Ticker</label><input id="in-ticker" class="input" placeholder="PSP5"></div>
            <div class="field"><label>Yahoo symbol</label><input id="in-yahoo" class="input" placeholder="PSP5.PA"></div>
            <div class="field" style="grid-column:1/-1"><label>Name</label><input id="in-name" class="input" placeholder="Amundi PEA S&amp;P 500 UCITS ETF Acc"></div>
          </div>
        </div>
      </div>
    </section>
  </div>

  <section>
    <div class="sechead"><h2>Transactions</h2><span class="secmeta">${s.transactions.length} recorded · newest first</span></div>
    <div class="card scroll">${
      s.transactions.length
        ? `<table class="grid"><thead><tr>
            <th>Date</th><th>Side</th><th>Ticker</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Fees</th><th>Note</th><th></th>
          </tr></thead><tbody>${txRows}</tbody></table>`
        : `<div style="padding:34px 20px;text-align:center">
            <div style="font:600 13.5px/1.3 var(--sans);color:var(--tx2)">No transactions yet</div>
            <div style="font:500 12px/1.5 var(--sans);color:var(--tx3);margin-top:5px">Record your opening buys to seed quantities and PRU.</div>
          </div>`
    }</div>
  </section>

  <section class="panel" style="margin-top:var(--gap)">
    <button id="set-fb-btn" class="fbbtn" onclick="toggleFb('set-fb')"><span class="caret">▸</span>INVESTOR PROFILE &amp; SOURCES (JSON)</button>
    <div id="set-fb" class="fbbody hidden">
      <p class="fbhint">Read by the daily audit: <code>profile</code> (objectif, strategie, allocation…), <code>reddit_subs</code>, <code>news_rss</code>.</p>
      <textarea id="set-json" class="input" spellcheck="false">${esc(s.settingsJson)}</textarea>
      <button class="cta" style="margin-top:11px" onclick="saveSettings()">Save settings</button>
      <div id="set-msg" class="msg"></div>
    </div>
  </section>

  <div style="text-align:center;margin-top:26px;font:500 11px/1.5 var(--mono);color:var(--tx3)">brain-runner · portfolio ledger · ${esc(s.host)}</div>
</div>

<script>
const $=id=>document.getElementById(id);
const post=(url,body)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-SB-Action':'1'},body:JSON.stringify(body||{})}).then(r=>r.json());
const refresh=()=>location.reload();
function setGlyph(){var b=$('theme-btn');if(b)b.textContent=document.documentElement.getAttribute('data-theme')==='dark'?'☀':'☾'}
function toggleTheme(){var r=document.documentElement,t=r.getAttribute('data-theme')==='dark'?'light':'dark';r.setAttribute('data-theme',t);try{localStorage.setItem('br-theme',t)}catch(e){}setGlyph()}
function toggleFb(id){$(id).classList.toggle('hidden');$(id+'-btn').classList.toggle('open')}
let editId=null;
async function addTx(){
  const r=await post('portfolio/tx'+(editId?'/'+editId:''),{at:$('tx-at').value,ticker:$('tx-ticker').value,side:$('tx-side').value,
    quantity:$('tx-qty').value,unitPrice:$('tx-price').value,fees:$('tx-fees').value||0,note:$('tx-note').value});
  if(r.ok)refresh();else $('tx-msg').textContent=r.error||'failed';
}
function editTx(btn){
  const t=JSON.parse(btn.dataset.tx);
  editId=t.id;
  $('tx-at').value=t.at;$('tx-ticker').value=t.ticker;$('tx-side').value=t.side;
  $('tx-qty').value=t.quantity;$('tx-price').value=t.unitPrice;$('tx-fees').value=t.fees||'';$('tx-note').value=t.note;
  $('tx-btn').textContent='Save transaction';$('tx-cancel').classList.remove('hidden');$('tx-msg').textContent='';
  $('tx-btn').scrollIntoView({block:'center',behavior:'smooth'});
}
let priceAuto='';
async function fillPrice(){
  const t=$('tx-ticker').value,d=$('tx-at').value,p=$('tx-price');
  if(!t||!d)return;
  if(p.value&&p.value!==priceAuto)return; // hand-typed price wins — never clobber it
  const r=await fetch('portfolio/price?ticker='+encodeURIComponent(t)+'&date='+encodeURIComponent(d)).then(r=>r.json()).catch(()=>({}));
  if(typeof r.price!=='number'){$('tx-price-hint').textContent='';return}
  priceAuto=String(r.price);p.value=priceAuto;
  $('tx-price-hint').textContent='close '+r.asOf+(r.source==='snapshot'?' · from local snapshot':'');
}
const show=(id,on)=>$(id)&&$(id).classList.toggle('hidden',!on);
let matches=[],chosen=-1;
async function lookupIsin(){
  $('in-msg').textContent='';
  const r=await fetch('portfolio/lookup?isin='+encodeURIComponent($('in-isin').value)).then(r=>r.json());
  if(r.error){$('in-msg').textContent=r.error;show('in-found',false);show('in-match-wrap',false);return}
  matches=r.results;
  const sel=$('in-match');sel.innerHTML='';
  matches.forEach((m,i)=>sel.add(new Option(m.symbol+' · '+m.name+' · '+m.exchange,i)));
  show('in-match-wrap',matches.length>1);
  fillMatch(0);
}
function fillMatch(i){chosen=+i;const m=matches[chosen];if(!m)return;
  $('in-found-name').textContent=m.name||m.symbol;
  $('in-found-sym').textContent=m.symbol+' · '+m.exchange;
  show('in-found',true);
}
async function addInstr(){
  const manual=$('in-ticker').value.trim();
  const m=matches[chosen];
  const src=manual?{ticker:manual,yahooSymbol:$('in-yahoo').value.trim(),name:$('in-name').value.trim()}
    :m?{ticker:m.symbol.split('.')[0],yahooSymbol:m.symbol,name:m.name||m.symbol}:null;
  if(!src){$('in-msg').textContent='Fetch the ISIN first (or open manual entry below).';return}
  // A blank TEXT field means "leave as is" (the server keeps stored values for omitted keys); the
  // account SELECT is always sent, since its empty option is an explicit "no envelope".
  const body={...src,isin:$('in-isin').value.trim().toUpperCase(),bucket:$('in-bucket').value,
    role:$('in-role').value,watch:$('in-watch').checked,account:$('in-account').value};
  for(const k of ['isin','bucket','role','yahooSymbol','name'])if(!body[k])delete body[k];
  const r=await post('portfolio/instrument',body);
  if(r.ok)refresh();else $('in-msg').textContent=r.error||'failed';
}
function editInstr(btn){
  const i=JSON.parse(btn.dataset.instr);
  $('in-isin').value=i.isin||'';$('in-bucket').value=i.bucket||'';$('in-role').value=i.role||'';
  $('in-watch').checked=!!i.watch;$('in-account').value=i.account||'';
  $('in-ticker').value=i.ticker;$('in-yahoo').value=i.yahooSymbol||'';$('in-name').value=i.name||'';
  show('in-fb',true);$('in-fb-btn').classList.add('open'); // fields live in the manual panel
  $('in-msg').textContent='Editing '+i.ticker+' — blank fields keep their current value.';
  $('in-isin').scrollIntoView({block:'center',behavior:'smooth'});
}
async function addAcc(){
  const r=await post('portfolio/account',{id:$('ac-id').value.trim(),label:$('ac-label').value.trim(),
    kind:$('ac-kind').value.trim(),managed:$('ac-managed').checked});
  if(r.ok)refresh();else $('ac-msg').textContent=r.error||'failed';
}
function editAcc(btn){
  const a=JSON.parse(btn.dataset.acc);
  $('ac-id').value=a.id;$('ac-label').value=a.label;$('ac-kind').value=a.kind;
  $('ac-managed').checked=!!a.managed;$('ac-msg').textContent='';
  $('ac-id').scrollIntoView({block:'center',behavior:'smooth'});
}
async function saveSettings(){
  const r=await post('portfolio/settings',{settings:$('set-json').value});
  if(r.ok)refresh();else $('set-msg').textContent=r.error||'failed';
}
setGlyph();
fillPrice();
// Chart crosshair: snap to the nearest snapshot date, draw the hairline there and list every
// line's value (and P&L vs invested) in one tooltip. Arrow keys walk dates on keyboard focus.
(()=>{
const c=$('vchart');if(!c)return;
const d=JSON.parse(c.dataset.c),tip=$('xh-tip'),xh=$('xh'),n=d.dates.length,span=d.W-d.L-d.R;
const f=v=>v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})+' €';
let idx=-1;
function showAt(i){
  idx=i;
  const date=d.dates[i],px=d.L+i*span/(n-1);
  xh.setAttribute('transform','translate('+px+' 0)');xh.style.display='';
  tip.textContent='';
  const head=document.createElement('b');head.textContent=date;head.style.cssText='color:var(--tx2);font-family:var(--mono)';
  tip.append(head);
  for(const s of d.series){
    const v=s.v[date];if(v===undefined)continue;
    const row=document.createElement('div'),key=document.createElement('span'),val=document.createElement('span');
    key.style.cssText='display:inline-block;width:12px;height:2px;background:'+s.color+';vertical-align:middle;margin-right:6px';
    val.style.cssText='font-family:var(--mono);font-weight:600;color:var(--tx)';
    val.textContent=f(v);
    row.append(key,document.createTextNode(s.label+' '),val);
    const inv=s.i[date];
    if(inv!==undefined){
      const p=document.createElement('span');
      p.style.color=v-inv>=0?'var(--ok)':'var(--bad)';
      p.textContent=' '+(v-inv>=0?'+':'')+f(v-inv);
      row.append(p);
    }
    tip.append(row);
  }
  tip.style.display='block';
  const r=c.getBoundingClientRect(),sx=px*r.width/d.W;
  tip.style.left=((r.left-c.parentElement.getBoundingClientRect().left)+c.parentElement.scrollLeft
    +(sx+14+tip.offsetWidth>r.width?sx-tip.offsetWidth-14:sx+14))+'px';
}
const hide=()=>{xh.style.display='none';tip.style.display='none';idx=-1};
c.addEventListener('pointermove',e=>{
  const r=c.getBoundingClientRect();
  showAt(Math.max(0,Math.min(n-1,Math.round(((e.clientX-r.left)*d.W/r.width-d.L)*(n-1)/span))));
});
c.addEventListener('pointerleave',hide);
c.addEventListener('focus',()=>showAt(n-1));
c.addEventListener('blur',hide);
c.addEventListener('keydown',e=>{
  if(e.key!=='ArrowLeft'&&e.key!=='ArrowRight')return;
  e.preventDefault();
  showAt(Math.max(0,Math.min(n-1,(idx<0?n-1:idx)+(e.key==='ArrowRight'?1:-1))));
});
})();
</script>
</body></html>`;
}
