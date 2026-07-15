import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { log } from './log.js';
import type { RunnerConfig } from './config.js';
import type { ClaudeAuth } from './claude.js';
import type { JobScheduler } from './scheduler.js';
import { IgLoginSession, checkSession } from './ig.js';

/**
 * The shared status + auth page — the one browser-facing surface of the runner. Both
 * sign-ins are guided pipelines: Claude via PKCE (user pastes the one code Anthropic
 * displays), Instagram via a real login form proxied to instagrapi (2FA/challenge codes
 * round-trip through the page). Credentials are never logged, never echoed, never stored —
 * only the resulting token / session.json persist, on the /state volume.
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

  // Credential-accepting endpoints refuse plain HTTP unless explicitly overridden:
  // front the dashboard with the NPM/TLS proxy (same posture as /mcp).
  const requireTls = (req: Request, res: Response, next: NextFunction): void => {
    if (req.secure || req.headers['x-forwarded-proto'] === 'https' || cfg.ALLOW_INSECURE_AUTH) return next();
    res.status(403).json({
      error: 'Credentials over plain HTTP refused. Front the dashboard with TLS (NPM) or set ALLOW_INSECURE_AUTH=true for first-boot LAN setup.',
    });
  };

  const igLogin = new IgLoginSession(cfg);
  // IG session health is checked on demand (it spawns python + a network call), cached for display.
  let igStatus: { ok: boolean; username?: string; checkedAt?: string } = { ok: false };

  app.get('/', async (_req: Request, res: Response) => {
    const token = await auth.load();
    res.type('html').send(renderPage({
      vaultName: cfg.OBSIDIAN_VAULT_NAME,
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

  // --- Jobs --------------------------------------------------------------------------
  app.post('/jobs/:id/run', async (req: Request, res: Response) => {
    const started = await scheduler.trigger(req.params.id ?? '');
    res.status(started ? 202 : 409).json({ started });
  });

  return app;
}

interface PageState {
  vaultName: string;
  jobs: ReturnType<JobScheduler['snapshot']>;
  claude: { signedIn: boolean; obtainedAt: string; hasRefresh: boolean; daysLeft: number | null };
  ig: { ok: boolean; username?: string; checkedAt?: string };
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** ISO → local "YYYY-MM-DD HH:MM" (state stores UTC; the owner reads wall-clock time). */
const localTs = (iso: string): string => new Date(iso).toLocaleString('sv-SE').slice(0, 16);

function renderPage(s: PageState): string {
  const claudeLine = s.claude.signedIn
    ? `✅ Signed in since ${esc(s.claude.obtainedAt.slice(0, 10))}` +
      (s.claude.hasRefresh
        ? ' — session auto-refreshes before each run'
        : s.claude.daysLeft !== null
          ? ` — token expires in <b>${s.claude.daysLeft}</b> day(s)`
          : ' — long-lived token (~1 year from issue)')
    : '❌ Not signed in';
  const igLine = s.ig.ok
    ? `✅ Session alive${s.ig.username ? ` as <b>@${esc(s.ig.username)}</b>` : ''}${s.ig.checkedAt ? ` (checked ${esc(localTs(s.ig.checkedAt))})` : ''}`
    : `❌ No valid session${s.ig.checkedAt ? ` (checked ${esc(localTs(s.ig.checkedAt))})` : ' (not checked yet)'}`;

  const jobRows = s.jobs
    .map(
      (j) => `<tr>
        <td>${esc(j.id)}</td>
        <td>${
          j.running
            ? '🏃 running'
            : j.lastResult
              ? j.lastResult.ok
                ? `✅ ok${j.lastResult.message ? ` — ${esc(j.lastResult.message)}` : ''}`
                : `❌ ${esc(j.lastResult.message ?? 'failed')}`
              : '—'
        }</td>
        <td>${j.lastRunAt ? esc(localTs(j.lastRunAt)) : '—'}</td>
        <td>${j.nextRunAt ? esc(localTs(j.nextRunAt)) : '—'}</td>
        <td>${j.totalItems}</td>
        <td><button onclick="post('/jobs/${esc(j.id)}/run').then(refresh)">Run now</button></td>
      </tr>`,
    )
    .join('');

  // Produced notes, newest first. With OBSIDIAN_VAULT_NAME set they open straight in Obsidian.
  const noteLink = (path: string): string => {
    const name = esc(path.split('/').pop()?.replace(/\.md$/, '') ?? path);
    if (!s.vaultName) return `<span title="${esc(path)}">${name}</span>`;
    const href = `obsidian://open?vault=${encodeURIComponent(s.vaultName)}&file=${encodeURIComponent(path.replace(/\.md$/, ''))}`;
    return `<a href="${esc(href)}" title="${esc(path)}">${name}</a>`;
  };
  const producedRows = s.jobs
    .flatMap((j) => j.recentNotes.map((n) => ({ job: j.id, ...n })))
    .sort((a, b) => b.at.localeCompare(a.at))
    .map((n) => `<tr><td>${esc(localTs(n.at))}</td><td>${esc(n.job)}</td><td>${noteLink(n.path)}</td></tr>`)
    .join('');
  const producedSection = producedRows
    ? `<h2>Produced notes</h2>
<table><tr><th>Run</th><th>Job</th><th>Note</th></tr>${producedRows}</table>
${s.vaultName ? '' : '<p class="hint">Set OBSIDIAN_VAULT_NAME to make these open directly in Obsidian.</p>'}`
    : '';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>brain-runner</title>
<style>
  body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#1a1a1a;background:#fafafa}
  @media(prefers-color-scheme:dark){body{color:#e6e6e6;background:#151515}input{background:#222;color:#eee;border-color:#444}}
  h1{font-size:1.4rem} h2{font-size:1.05rem;margin-top:2rem;border-bottom:1px solid #8884;padding-bottom:.3rem}
  table{border-collapse:collapse;width:100%} td,th{padding:.35rem .6rem;border-bottom:1px solid #8883;text-align:left;font-size:.9rem}
  input{padding:.4rem;border:1px solid #bbb;border-radius:4px;margin:.15rem 0;width:16rem;max-width:100%}
  button{padding:.4rem .8rem;border:0;border-radius:4px;background:#4a6cf7;color:#fff;cursor:pointer}
  button:hover{background:#3a56c8} .msg{margin:.5rem 0;font-size:.9rem;white-space:pre-wrap} .hint{font-size:.8rem;opacity:.7}
  section{margin-bottom:1rem}
</style></head><body>
<h1>🧠 brain-runner</h1>

<h2>Jobs</h2>
<table><tr><th>Job</th><th>Last result</th><th>Last run</th><th>Next run</th><th>Items</th><th></th></tr>${jobRows}</table>

${producedSection}

<h2>Claude (subscription)</h2>
<section>
  <p>${claudeLine}</p>
  <button onclick="claudeStart()">Sign in with Claude</button>
  <div id="claude-flow" style="display:none">
    <p class="msg">1. Open <a id="claude-link" target="_blank" rel="noopener">this authorization link</a> and approve.<br>
    2. Anthropic will display a code — paste it here:</p>
    <input id="claude-code" placeholder="code#state"> <button onclick="claudeCode()">Finish sign-in</button>
  </div>
  <p class="hint">Fallback: run <code>claude setup-token</code> on any machine and paste the token —</p>
  <input id="claude-token" placeholder="sk-ant-oat01-…" type="password"> <button onclick="claudeToken()">Save token</button>
  <p class="msg" id="claude-msg"></p>
</section>

<h2>Instagram</h2>
<section>
  <p>${igLine} <button onclick="post('/auth/ig/check').then(refresh)">Check now</button></p>
  <input id="ig-user" placeholder="username" autocomplete="off"><br>
  <input id="ig-pass" placeholder="password" type="password" autocomplete="off"><br>
  <button onclick="igLogin()">Sign in</button>
  <div id="ig-code-row" style="display:none">
    <p class="msg" id="ig-code-prompt"></p>
    <input id="ig-code" placeholder="123456"> <button onclick="igCode()">Submit code</button>
  </div>
  <p class="hint">Fallback: paste a <code>sessionid</code> cookie from a logged-in browser —</p>
  <input id="ig-sessionid" placeholder="sessionid cookie value" type="password"> <button onclick="igSession()">Use session</button>
  <p class="msg" id="ig-msg"></p>
</section>

<script>
const $=id=>document.getElementById(id);
const post=(url,body)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}).then(r=>r.json());
const refresh=()=>location.reload();
async function claudeStart(){const r=await post('/auth/claude/start');if(r.url){$('claude-link').href=r.url;$('claude-flow').style.display='block'}else $('claude-msg').textContent=r.error||'failed'}
async function claudeCode(){const r=await post('/auth/claude/code',{code:$('claude-code').value});$('claude-code').value='';if(r.ok)refresh();else $('claude-msg').textContent=r.error||'failed'}
async function claudeToken(){const r=await post('/auth/claude/token',{token:$('claude-token').value});$('claude-token').value='';if(r.ok)refresh();else $('claude-msg').textContent=r.error||'failed'}
function igHandle(r){$('ig-pass').value='';
  if(r.status==='ok')refresh();
  else if(r.status==='code_required'){$('ig-code-row').style.display='block';$('ig-code-prompt').textContent=r.kind==='2fa'?'Enter your two-factor code:':'Instagram sent you a security code (email/SMS) — enter it:'}
  else $('ig-msg').textContent=r.message||'failed'}
async function igLogin(){igHandle(await post('/auth/ig/login',{username:$('ig-user').value,password:$('ig-pass').value}))}
async function igSession(){const v=$('ig-sessionid').value;$('ig-sessionid').value='';igHandle(await post('/auth/ig/login',{sessionid:v}))}
async function igCode(){igHandle(await post('/auth/ig/code',{code:$('ig-code').value}))}
</script>
</body></html>`;
}
