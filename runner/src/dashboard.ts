import path from 'node:path';
import { promises as fs } from 'node:fs';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { log } from './log.js';
import type { RunnerConfig } from './config.js';
import type { ClaudeAuth } from './claude.js';
import { FAILURE_ALERT_THRESHOLD, type JobScheduler } from './scheduler.js';
import { RECENT_NOTES_CAP } from './jobs/types.js';
import { IgLoginSession, checkSession } from './ig.js';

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

export function buildDashboard(
  cfg: RunnerConfig,
  auth: ClaudeAuth,
  scheduler: JobScheduler,
): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  // Optional basic auth (user `brain`). LAN-only by deployment, but defense in depth is cheap.
  if (cfg.DASHBOARD_PASSWORD) {
    const expected = 'Basic ' + Buffer.from(`brain:${cfg.DASHBOARD_PASSWORD}`).toString('base64');
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.headers.authorization === expected) return next();
      res.set('WWW-Authenticate', 'Basic realm="brain-runner"').status(401).send('Auth required');
    });
  }

  const isSecure = (req: Request): boolean =>
    req.secure || req.headers['x-forwarded-proto'] === 'https';

  // Credential-accepting endpoints refuse plain HTTP unless explicitly overridden:
  // front the dashboard with the NPM/TLS proxy (same posture as /mcp).
  const requireTls = (req: Request, res: Response, next: NextFunction): void => {
    if (isSecure(req) || cfg.ALLOW_INSECURE_AUTH) return next();
    res.status(403).json({
      error: 'Credentials over plain HTTP refused. Front the dashboard with TLS (NPM) or set ALLOW_INSECURE_AUTH=true for first-boot LAN setup.',
    });
  };

  const igLogin = new IgLoginSession(cfg);
  // IG session health is checked on demand (it spawns python + a network call), cached for display.
  let igStatus: { ok: boolean; username?: string; checkedAt?: string } = { ok: false };

  app.get('/', async (req: Request, res: Response) => {
    const token = await auth.load();
    const graphHeader = req.headers['x-brain-graph-url'];
    res.type('html').send(renderPage({
      vaultName: cfg.OBSIDIAN_VAULT_NAME,
      host: req.headers.host ?? `brain-runner:${cfg.DASHBOARD_PORT}`,
      // Set by brain-mcp's /ui/runner proxy — renders a back-link to the graph UI.
      graphUrl: typeof graphHeader === 'string' ? graphHeader : undefined,
      credsAllowed: isSecure(req) || cfg.ALLOW_INSECURE_AUTH,
      jobs: scheduler.snapshot(),
      claude: token
        ? {
            signedIn: true,
            obtainedAt: token.obtainedAt,
            hasRefresh: Boolean(token.refreshToken),
            daysLeft:
              token.expiresAt !== undefined
                ? Math.floor((token.expiresAt - Date.now()) / 86_400_000)
                : null,
          }
        : { signedIn: false, obtainedAt: '', hasRefresh: false, daysLeft: null },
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

  return app;
}

interface PageState {
  vaultName: string;
  host: string;
  /** When served through brain-mcp's /ui/runner proxy: where the graph UI lives. */
  graphUrl?: string | undefined;
  /** TLS (or the explicit override) — when false, credential forms render disabled with a hint. */
  credsAllowed: boolean;
  jobs: ReturnType<JobScheduler['snapshot']>;
  claude: { signedIn: boolean; obtainedAt: string; hasRefresh: boolean; daysLeft: number | null };
  ig: { ok: boolean; username?: string; checkedAt?: string };
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** ISO → local "YYYY-MM-DD HH:MM" (state stores UTC; the owner reads wall-clock time). */
const localTs = (iso: string): string => new Date(iso).toLocaleString('sv-SE').slice(0, 16);

const GUARD_TEXT = 'Front with TLS or enable the first-boot override to submit credentials over plain HTTP.';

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

function jobRow(j: PageState['jobs'][number]): string {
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
  const noteRows = s.jobs
    .flatMap((j) => j.recentNotes.map((n) => ({ job: j.id, ...n })))
    .sort((a, b) => b.at.localeCompare(a.at));
  const totalItems = s.jobs.reduce((n, j) => n + j.totalItems, 0);
  const notesMeta = noteRows.length
    ? `${noteRows.length} of ${totalItems} · newest first · capped at ${RECENT_NOTES_CAP}`
    : `capped at ${RECENT_NOTES_CAP}`;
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
  const cWarn = c.signedIn && !c.hasRefresh && c.daysLeft !== null && c.daysLeft <= 14;
  const cExpText = c.hasRefresh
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

  const jobsHtml = s.jobs.map(jobRow).join('');

  // Right side of the header is identical in both variants: transport pill + theme toggle.
  const headerRight = `<div style="display:flex;align-items:center;gap:9px;margin-left:auto">
      <div style="display:inline-flex;align-items:center;gap:7px;background:var(--card);border:1px solid var(--line);border-radius:9px;padding:7px 11px;box-shadow:var(--shadow-sm)">
        <span class="dot" style="width:7px;height:7px;background:${s.credsAllowed ? 'var(--ok)' : 'var(--warn)'};box-shadow:0 0 7px ${s.credsAllowed ? 'var(--ok)' : 'var(--warn)'}"></span>
        <span style="font:600 11.5px/1 var(--mono);color:var(--tx2)">${esc(s.host)}</span>
      </div>
      <button id="theme-btn" title="Toggle theme" onclick="toggleTheme()" style="width:38px;height:38px;border-radius:9px;background:var(--card);border:1px solid var(--line);color:var(--tx2);font-size:15px;cursor:pointer;box-shadow:var(--shadow-sm);display:flex;align-items:center;justify-content:center">☀</button>
    </div>`;

  // Proxied under /ui/runner: merge into the SECOND BRAIN navbar (GRAPH | JOBS tabs, JOBS
  // active) so the graph and this page read as one app. Standalone: the brain-runner header.
  const header = s.graphUrl
    ? `<header style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:var(--gap)">
    <div style="display:flex;align-items:center;gap:11px;min-width:0">
      <div style="width:11px;height:11px;border-radius:50%;background:#5ee9d8;box-shadow:0 0 14px #38d6c6,0 0 4px #fff;animation:br-pulse 2.6s ease-in-out infinite;flex:none"></div>
      <div style="line-height:1.1;min-width:0">
        <div style="font:700 14px/1 var(--sans);letter-spacing:.14em">SECOND BRAIN</div>
        <div style="font:500 10px/1.4 var(--mono);color:var(--tx3);letter-spacing:.1em;margin-top:3px">JOB&nbsp;RUNNER</div>
      </div>
    </div>
    <nav style="display:flex;gap:2px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:3px;flex:none">
      <a href="${esc(s.graphUrl)}" style="padding:7px 13px;border-radius:7px;font:600 11px var(--mono);letter-spacing:.1em;color:var(--tx3);text-decoration:none">GRAPH</a>
      <span style="padding:7px 13px;border-radius:7px;font:600 11px var(--mono);letter-spacing:.1em;background:var(--accent-soft);color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)">JOBS</span>
    </nav>
    ${headerRight}
  </header>`
    : `<header style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:var(--gap)">
    <div style="position:relative;width:46px;height:46px;border-radius:13px;background:var(--card);border:1px solid var(--line);display:flex;align-items:center;justify-content:center;box-shadow:var(--shadow-sm);flex:none">
      <div style="position:absolute;inset:-1px;border-radius:13px;background:radial-gradient(circle at 50% 42%,var(--brain-glow),transparent 68%)"></div>
      <span style="font-size:24px;position:relative;filter:saturate(1.1)">🧠</span>
    </div>
    <div style="line-height:1.15;min-width:0">
      <div style="font:700 20px/1 var(--sans);letter-spacing:-.01em">brain-runner</div>
      <div style="font:500 11.5px/1.3 var(--mono);color:var(--tx3);margin-top:4px">self-hosted · scheduled AI jobs</div>
    </div>
    ${headerRight}
  </header>`;

  return `<!doctype html>
<html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>brain-runner</title>
<script>try{var t=localStorage.getItem('br-theme');if(t)document.documentElement.setAttribute('data-theme',t)}catch(e){}</script>
<style>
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
</style></head><body>
<div class="wrap">

  ${header}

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

    <section class="panel">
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

    <section class="panel">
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
const post=(url,body)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}).then(r=>r.json());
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
