import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Rail } from './Rail';
import { JobsScreen } from './screens/Jobs';
import type { Me, RunnerRun, RunnerStatus } from './api';
import { buildItems, relTime, scheduleText, sections } from './jobs/model';

const job = (o: Partial<RunnerStatus['jobs'][number]>): RunnerStatus['jobs'][number] => ({
  id: 'briefing', description: 'Briefing du matin', running: false, manual: false, schedule: 'chaque jour à 06:00',
  nextRunAt: '2026-06-14T06:00:00Z', lastRunAt: '2026-06-13T06:00:00Z', lastResult: { ok: true, message: '' }, consecutiveFailures: 0, ...o,
});
const base: RunnerStatus = {
  at: '2026-06-13T10:00:00Z',
  jobs: [job({}), job({ id: 'memory-consolidate-apply', description: 'Applique', manual: true, lastResult: null, lastRunAt: null, nextRunAt: null })],
  claude: { signedIn: true, obtainedAt: '', hasRefresh: true, expired: false, daysLeft: 20 },
  instagram: { ok: false, username: null, checkedAt: null },
  spend30: { briefing: { runs: 5, ms: 120_000, calls: 5, turns: 9, tokensIn: 1000, tokensOut: 500, costUsd: 1.5 } },
  daily: [],
};
const runs: RunnerRun[] = [
  { id: 2, job: 'briefing', at: '2026-06-13T06:00:00Z', ok: true, items: 2, message: 'fait', notes: ['Projects/note.md', 'https://example.com/x', 'javascript:alert(1)'], notesTotal: 5, ms: 4000, tokensIn: 10, tokensOut: 5, costUsd: 0.25 },
  { id: 1, job: 'briefing', at: '2026-06-12T06:00:00Z', ok: false, items: 0, message: 'boom', notes: [], notesTotal: 0, ms: 100, tokensIn: 0, tokensOut: 0, costUsd: 0 },
];
const me = (o: Partial<Me> = {}): Me => ({ unscoped: true, runner: true, scope: null, ...o });

interface Call { path: string; init?: RequestInit }
function stub(handlers: Record<string, () => { status?: number; body: unknown }> = {}, initial: RunnerStatus = base, runList: RunnerRun[] = runs) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    calls.push({ path, init });
    const h = handlers[path];
    if (h) {
      const r = h();
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }
    if (path === '/ui/runner/status.json') return new Response(JSON.stringify(initial));
    if (path === '/ui/runner/runs.json') return new Response(JSON.stringify({ runs: runList }));
    if (path === '/ui/runner/dry-runs.json') return new Response(JSON.stringify({ dirs: [] }));
    return new Response('{}', { status: 404 });
  });
  return calls;
}
const posts = (calls: Call[]) => calls.filter((c) => c.init?.method === 'POST');

afterEach(() => vi.unstubAllGlobals());

describe('Jobs screen', () => {
  it('renders jobs and recent runs from fixtures; only http(s) notes become links', async () => {
    stub();
    const { container } = render(<JobsScreen me={me()} />);
    expect(await screen.findByText('Briefing du matin')).toBeTruthy();
    expect(screen.getByText('chaque jour à 06:00')).toBeTruthy();
    expect(screen.getByText('Planifiés')).toBeTruthy();
    expect(screen.getByText('Manuels')).toBeTruthy();
    expect(screen.getByText('jamais lancé')).toBeTruthy();
    expect(screen.getByText('Projects/note.md')).toBeTruthy();
    expect(screen.getByText('https://example.com/x').closest('a')?.getAttribute('href')).toBe('https://example.com/x');
    expect(screen.getByText('javascript:alert(1)').closest('a')).toBeNull();
    expect(screen.getByText('boom')).toBeTruthy();
    expect(screen.getByText('+2 autres')).toBeTruthy();
    expect(container.querySelector('#claude-account')).toBeTruthy();
    expect(container.querySelector('#instagram-account')).toBeTruthy();
  });

  it('"Lancer" posts with the action header, then refreshes the status', async () => {
    const calls = stub({ '/ui/runner/jobs/briefing/run': () => ({ status: 202, body: { started: true } }) });
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByLabelText(/: briefing$/));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    const p = posts(calls)[0]!;
    expect(p.path).toBe('/ui/runner/jobs/briefing/run');
    expect((p.init!.headers as Record<string, string>)['X-SB-Action']).toBe('1');
    await waitFor(() => expect(calls.filter((c) => c.path === '/ui/runner/status.json').length).toBeGreaterThan(1));
  });

  it('a 409 shows that the job is already running', async () => {
    stub({ '/ui/runner/jobs/briefing/run': () => ({ status: 409, body: { started: false } }) });
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByLabelText(/: briefing$/));
    expect((await screen.findByRole('alert')).textContent).toMatch(/déjà en cours/);
  });

  it('a running job disables its button and the screen polls until it ends', async () => {
    let n = 0;
    const calls = stub({
      '/ui/runner/status.json': () => ({ body: { ...base, jobs: [job({ running: ++n < 3 })] } }),
    });
    render(<JobsScreen me={me()} pollMs={20} />);
    const btn = (await screen.findByLabelText(/: briefing$/)) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe('En cours…');
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toMatch(/en cours/);
    await waitFor(() => expect(((screen.getByLabelText(/: briefing$/)) as HTMLButtonElement).disabled).toBe(false));
    const seen = calls.filter((c) => c.path === '/ui/runner/status.json').length;
    await new Promise((r) => setTimeout(r, 100));
    expect(calls.filter((c) => c.path === '/ui/runner/status.json').length).toBe(seen); // polling stopped
  });

  it('never overlaps requests when the runner is slow', async () => {
    let inFlight = 0;
    let max = 0;
    let n = 0;
    vi.stubGlobal('fetch', async (path: string) => {
      if (path === '/ui/runner/runs.json') return new Response(JSON.stringify({ runs }));
      if (path === '/ui/runner/dry-runs.json') return new Response(JSON.stringify({ dirs: [] }));
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 60));
      inFlight--;
      return new Response(JSON.stringify({ ...base, jobs: [job({ running: ++n < 4 })] }));
    });
    render(<JobsScreen me={me()} pollMs={5} />);
    await waitFor(() => expect(n).toBeGreaterThanOrEqual(4), { timeout: 2000 });
    expect(max).toBe(1);
  });

  it('ignores a stale response that lands after a newer one', async () => {
    let n = 0;
    const two = { ...base, jobs: [job({ id: 'a', description: 'INIT' }), job({ id: 'b', description: 'INIT-B' })] };
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response('{"started":true}', { status: 202 });
      if (path === '/ui/runner/runs.json') return new Response(JSON.stringify({ runs }));
      if (path === '/ui/runner/dry-runs.json') return new Response(JSON.stringify({ dirs: [] }));
      const call = ++n;
      if (call === 1) return new Response(JSON.stringify(two));
      if (call === 2) {
        await new Promise((r) => setTimeout(r, 120)); // older request, answers last
        return new Response(JSON.stringify({ ...two, jobs: [job({ id: 'a', description: 'STALE' })] }));
      }
      return new Response(JSON.stringify({ ...two, jobs: [job({ id: 'a', description: 'FRESH' })] }));
    });
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByLabelText(/: a$/));
    await waitFor(() => expect(n).toBe(2));
    fireEvent.click(screen.getByLabelText(/: b$/));
    expect(await screen.findByText('FRESH')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 250));
    expect(screen.queryByText('STALE')).toBeNull();
    expect(screen.getByText('FRESH')).toBeTruthy();
  });

  it('stops polling on unmount', async () => {
    const calls = stub({ '/ui/runner/status.json': () => ({ body: { ...base, jobs: [job({ running: true })] } }) });
    const { unmount } = render(<JobsScreen me={me()} pollMs={10} />);
    await screen.findByLabelText(/: briefing$/);
    unmount();
    await new Promise((r) => setTimeout(r, 30));
    const seen = calls.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(calls.length).toBe(seen);
  });

  it('a running job says what it is doing; the log button opens its lines, newest first, read again until the run ends', async () => {
    let n = 0;
    const lines = [
      { ts: '2026-06-13T10:00:00Z', level: 'info', msg: 'job started', detail: 'job=briefing' },
      { ts: '2026-06-13T10:00:05Z', level: 'warn', msg: 'captions unreadable, trying whisper', detail: 'error=HTTP 429' },
    ];
    const calls = stub({
      '/ui/runner/status.json': () => ({ body: { ...base, jobs: [job({ running: true, activity: 'whisper running · done=40 %' })] } }),
      '/ui/runner/jobs/briefing/log.json': () => ({
        body: { running: ++n < 3, startedAt: '2026-06-13T10:00:00Z', lines: n < 2 ? lines : [...lines, { ts: '2026-06-13T10:01:00Z', level: 'error', msg: 'video failed', detail: '' }] },
      }),
    });
    const logReads = () => calls.filter((c) => c.path.endsWith('/log.json')).length;
    render(<JobsScreen me={me()} pollMs={20} />);
    expect(await screen.findByText('whisper running · done=40 %')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Voir le journal (briefing)'));
    const dialog = await screen.findByRole('dialog', { name: 'Journal : briefing' });
    await within(dialog).findByText(/video failed/);
    const items = within(dialog).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatch(/erreur : video failed$/);
    expect(items[1]).toMatch(/attention : captions unreadable, trying whisper · error=HTTP 429$/);
    expect(items[2]).toMatch(/job started · job=briefing$/);
    await waitFor(() => expect(logReads()).toBe(3));
    await new Promise((r) => setTimeout(r, 80));
    expect(logReads()).toBe(3); // the third answer said the run had ended
    fireEvent.click(within(dialog).getByText('Fermer'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the log of a job that has not run says so, and a failed read is reported', async () => {
    let fail = false;
    stub({ '/ui/runner/jobs/briefing/log.json': () => (fail ? { status: 502, body: {} } : { body: { running: false, startedAt: null, lines: [] } }) });
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByLabelText('Voir le journal (briefing)'));
    expect(await screen.findByText(/n’a pas tourné depuis le démarrage du runner/)).toBeTruthy();
    fireEvent.click(screen.getByText('Fermer'));
    fail = true;
    fireEvent.click(screen.getByLabelText('Voir le journal (briefing)'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Journal indisponible/);
  });

  it('an -apply job asks for confirmation in-app before posting', async () => {
    const calls = stub({ '/ui/runner/jobs/memory-consolidate-apply/run': () => ({ status: 202, body: { started: true } }) });
    render(<JobsScreen me={me()} />);
    const opener = await screen.findByLabelText(/application$/);
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toMatch(/écrit dans le coffre/);
    expect(posts(calls)).toHaveLength(0);
    expect(document.activeElement?.textContent).toBe('Annuler'); // safe default
    fireEvent.keyDown(window, { key: 'Tab' }); // from Annuler to Lancer
    const confirmBtn = within(dialog).getByRole('button', { name: 'Lancer' });
    confirmBtn.focus();
    fireEvent.keyDown(window, { key: 'Tab' }); // wraps
    expect(document.activeElement?.textContent).toBe('Annuler');
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true }); // wraps back
    expect(document.activeElement).toBe(confirmBtn);
    within(dialog).getByText('Annuler').focus();
    fireEvent.click(screen.getByText('Annuler'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener); // focus returns to the opener
    expect(posts(calls)).toHaveLength(0);
    fireEvent.click(screen.getByLabelText(/application$/));
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
  });

  it('shows the runner as unavailable when its fetch fails or the session has no runner', async () => {
    stub({ '/ui/runner/status.json': () => ({ status: 502, body: {} }) });
    const { unmount } = render(<JobsScreen me={me()} />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Runner indisponible/);
    unmount();
    render(<JobsScreen me={me({ runner: false })} />);
    expect(screen.getByRole('alert').textContent).toMatch(/pas disponible/);
  });
});

// The tile, not the "À traiter" row (a whole-row button naming the same account).
const tile = async (name: RegExp) => (await screen.findAllByRole('button', { name })).find((b) => b.id.endsWith('-account'))!;
const openTile = async (name: RegExp) => {
  fireEvent.click(await tile(name));
  return screen.findByRole('dialog', { name: name.source.replace('\\', '') });
};
const CLAUDE = /Compte Claude/;
const INSTA = /Compte Instagram/;

describe('Claude account', () => {
  it('start shows the link, then the code step posts the code, clears the field and closes the dialog', async () => {
    const calls = stub({
      '/ui/runner/auth/claude/start': () => ({ body: { url: 'https://claude.ai/oauth/authorize?x=1' } }),
      '/ui/runner/auth/claude/code': () => ({ body: { ok: true } }),
    });
    render(<JobsScreen me={me()} />);
    await openTile(CLAUDE);
    fireEvent.click(screen.getByText('Se reconnecter'));
    const link = await screen.findByText('https://claude.ai/oauth/authorize?x=1');
    expect(link.closest('a')?.getAttribute('rel')).toMatch(/noopener/);
    expect(link.closest('a')?.getAttribute('target')).toBe('_blank');
    fireEvent.click(screen.getByText('J’ai le code'));
    const field = screen.getByLabelText(/Collez le code/) as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(field.autocomplete).toBe('off');
    fireEvent.change(field, { target: { value: 'abc#123' } });
    fireEvent.click(screen.getByText('Valider'));
    expect(field.value).toBe('');
    await waitFor(() => expect(posts(calls).some((c) => c.path === '/ui/runner/auth/claude/code' && c.init!.body === JSON.stringify({ code: 'abc#123' }))).toBe(true));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows the plain-HTTP refusal as a clear notice', async () => {
    stub({ '/ui/runner/auth/claude/start': () => ({ status: 403, body: { error: 'Credentials over plain HTTP refused. Front brain-mcp with TLS.' } }) });
    render(<JobsScreen me={me()} />);
    await openTile(CLAUDE);
    fireEvent.click(screen.getByText('Se reconnecter'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/refuse de recevoir des identifiants en HTTP/);
    expect(screen.getByRole('dialog', { name: 'Compte Claude' })).toBeTruthy(); // an error keeps it open
  });

  it('manual token field is password-typed, cleared after submit; a failure keeps the dialog; sign out asks first then closes', async () => {
    const calls = stub({
      '/ui/runner/auth/claude/token': () => ({ status: 400, body: { error: 'Token invalide' } }),
      '/ui/runner/auth/claude/signout': () => ({ body: { ok: true } }),
    });
    render(<JobsScreen me={me()} />);
    await openTile(CLAUDE);
    const field = (await screen.findByLabelText('Jeton setup-token')) as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(field.autocomplete).toBe('off');
    fireEvent.change(field, { target: { value: 'sk-ant-oat01-zzz' } });
    fireEvent.submit(field.closest('form')!);
    expect(field.value).toBe('');
    expect((await screen.findByText('Token invalide')).getAttribute('role')).toBe('alert');
    expect(screen.getByRole('dialog', { name: 'Compte Claude' })).toBeTruthy();
    expect(posts(calls).find((c) => c.path.endsWith('claude/token'))!.init!.body).toBe(JSON.stringify({ token: 'sk-ant-oat01-zzz' }));
    fireEvent.click(screen.getByText('Se déconnecter'));
    expect(screen.getByRole('dialog', { name: 'Se déconnecter de Claude ?' })).toBeTruthy();
    expect(posts(calls).some((c) => c.path.endsWith('signout'))).toBe(false);
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Se déconnecter de Claude ?' })).getByRole('button', { name: 'Se déconnecter' }));
    await waitFor(() => expect(posts(calls).some((c) => c.path === '/ui/runner/auth/claude/signout')).toBe(true));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a token accepted closes the dialog', async () => {
    const calls = stub({ '/ui/runner/auth/claude/token': () => ({ body: { ok: true } }) });
    render(<JobsScreen me={me()} />);
    await openTile(CLAUDE);
    const field = screen.getByLabelText('Jeton setup-token') as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'tok' } });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls).find((c) => c.path.endsWith('claude/token'))!.init!.body).toBe(JSON.stringify({ token: 'tok' }));
  });
});

describe('Instagram account', () => {
  it('login with credentials moves to the code step; the password is password-typed and cleared; the code closes the dialog', async () => {
    const calls = stub({
      '/ui/runner/auth/ig/login': () => ({ body: { status: 'code_required', kind: '2fa' } }),
      '/ui/runner/auth/ig/code': () => ({ body: { status: 'ok', username: 'me' } }),
    });
    render(<JobsScreen me={me()} />);
    await openTile(INSTA);
    const user = screen.getByLabelText('Nom d’utilisateur') as HTMLInputElement;
    const pass = screen.getByLabelText('Mot de passe') as HTMLInputElement;
    expect(user.type).toBe('text');
    expect(document.activeElement).toBe(user);
    expect(pass.type).toBe('password');
    expect(pass.autocomplete).toBe('off');
    fireEvent.change(user, { target: { value: 'moi' } });
    fireEvent.change(pass, { target: { value: 'hunter2' } });
    fireEvent.click(screen.getByText('Se connecter'));
    expect(pass.value).toBe('');
    const code = (await screen.findByLabelText(/Double authentification/)) as HTMLInputElement;
    expect(code.type).toBe('password');
    expect(code.autocomplete).toBe('off');
    const login = posts(calls).find((c) => c.path === '/ui/runner/auth/ig/login')!;
    expect(login.init!.body).toBe(JSON.stringify({ username: 'moi', password: 'hunter2' }));
    fireEvent.change(code, { target: { value: '123456' } });
    fireEvent.click(screen.getByText('Valider'));
    expect(code.value).toBe('');
    await waitFor(() => expect(posts(calls).find((c) => c.path === '/ui/runner/auth/ig/code')?.init?.body).toBe(JSON.stringify({ code: '123456' })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows the runner message on a failed login, keeps the dialog, and never puts credentials in the URL', async () => {
    const calls = stub({ '/ui/runner/auth/ig/login': () => ({ body: { status: 'error', message: 'Mauvais mot de passe' } }) });
    render(<JobsScreen me={me()} />);
    await openTile(INSTA);
    fireEvent.change(screen.getByLabelText('Nom d’utilisateur'), { target: { value: 'moi' } });
    fireEvent.change(screen.getByLabelText('Mot de passe'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByText('Se connecter'));
    expect(await screen.findByText('Mauvais mot de passe')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Compte Instagram' })).toBeTruthy();
    expect(calls.every((c) => !/moi|pw/.test(c.path))).toBe(true);
  });

  it('cookie fallback posts the sessionid and closes; "Oublier" only after confirmation, then closes', async () => {
    const calls = stub(
      { '/ui/runner/auth/ig/check': () => ({ body: { ok: true } }), '/ui/runner/auth/ig/login': () => ({ body: { status: 'ok', username: 'me' } }), '/ui/runner/auth/ig/forget': () => ({ body: { ok: true } }) },
      { ...base, instagram: { ok: true, username: 'me', checkedAt: null } },
    );
    render(<JobsScreen me={me()} />);
    await openTile(INSTA);
    fireEvent.click(screen.getByText('Vérifier maintenant'));
    await waitFor(() => expect(posts(calls).some((c) => c.path === '/ui/runner/auth/ig/check')).toBe(true));
    expect(screen.getByRole('dialog', { name: 'Compte Instagram' })).toBeTruthy(); // a check stays open
    const cookie = screen.getByLabelText('Cookie sessionid') as HTMLInputElement;
    expect(cookie.type).toBe('password');
    expect(cookie.autocomplete).toBe('off');
    fireEvent.change(cookie, { target: { value: 'sid123' } });
    fireEvent.submit(cookie.closest('form')!);
    expect(cookie.value).toBe('');
    await waitFor(() => expect(posts(calls).find((c) => c.path.endsWith('ig/login'))?.init?.body).toBe(JSON.stringify({ sessionid: 'sid123' })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await openTile(INSTA);
    fireEvent.click(screen.getByText('Oublier la session'));
    expect(screen.getByRole('dialog', { name: 'Oublier la session Instagram ?' })).toBeTruthy();
    expect(posts(calls).some((c) => c.path.endsWith('forget'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Oublier' }));
    await waitFor(() => expect(posts(calls).some((c) => c.path === '/ui/runner/auth/ig/forget')).toBe(true));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Rail Jobs item', () => {
  it('is an in-app route, and hidden when the runner is unavailable', () => {
    const { rerender } = render(<Rail route="/" runner={false} />);
    expect(screen.queryByLabelText('Jobs')).toBeNull();
    rerender(<Rail route="/jobs" runner />);
    const a = screen.getByLabelText('Jobs');
    expect(a.getAttribute('href')).toBe('/ui/jobs');
    expect(a.getAttribute('aria-current')).toBe('page');
  });
});

// ---------------------------------------------------------------- redesign
const NOW = Date.parse(base.at);
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const H = 3_600_000;
const D = 24 * H;
const healthy = (jobs: RunnerStatus['jobs']): RunnerStatus => ({ ...base, jobs, instagram: { ok: true, username: 'me', checkedAt: ago(H) } });
const run = (id: number, jobId: string, o: Partial<RunnerRun> = {}): RunnerRun => ({ id, job: jobId, at: ago(id * H), ok: true, items: 1, message: `m${id}`, notes: [], notesTotal: 0, ms: 1000, tokensIn: 0, tokensOut: 0, costUsd: 0, ...o });
const kpi = (label: string) => screen.getByText(label).parentElement!.textContent;

describe('formatting', () => {
  it('relTime is relative to the instant passed in', () => {
    expect(relTime(new Date(NOW + 3 * H).toISOString(), NOW)).toBe('dans 3 h');
    expect(relTime(ago(21 * H), NOW)).toBe('il y a 21 h');
    expect(relTime(ago(10 * 60_000), NOW)).toBe('il y a 10 min');
    expect(relTime(ago(3 * D), NOW)).toBe('il y a 3 j');
    expect(relTime(ago(5_000), NOW)).toBe('à l’instant');
    expect(relTime(null, NOW)).toBe('—');
    // the unit comes from the rounded value
    expect(relTime(new Date(NOW + 59.6 * 60_000).toISOString(), NOW)).toBe('dans 1 h');
    expect(relTime(ago(23.7 * H), NOW)).toBe('il y a 1 j');
  });
  it('scheduleText makes minutes readable and leaves other wording alone', () => {
    expect(scheduleText('toutes les 240 min')).toBe('toutes les 4 h');
    expect(scheduleText('toutes les 60 min')).toBe('toutes les heures');
    expect(scheduleText('toutes les 90 min')).toBe('toutes les 90 min');
    expect(scheduleText('toutes les 10080 min')).toBe('tous les 7 j');
    expect(scheduleText('chaque jour à 07:00')).toBe('chaque jour à 07:00');
  });
});

describe('sections', () => {
  it('puts failing first, then running, then the runner order; pairs only when both twins exist', () => {
    const jobs = [
      job({ id: 'a' }),
      job({ id: 'b', lastResult: { ok: false, message: 'x' }, consecutiveFailures: 1 }),
      job({ id: 'c', running: true }),
      job({ id: 'd' }),
      job({ id: 'e', manual: true }),
      job({ id: 'e-apply', manual: true }),
      job({ id: 'f-apply', manual: true }),
    ];
    const { planned, manual } = sections(jobs);
    expect(planned.map((i) => (i.kind === 'job' ? i.job.id : i.dry.id))).toEqual(['b', 'c', 'a', 'd']);
    expect(manual.map((i) => i.kind)).toEqual(['job', 'pair']); // singles share rows, full-width pairs last
    expect(buildItems(jobs).length).toBe(6);
  });
});

describe('attention', () => {
  it('KPI row counts errors, running jobs, the next run and accounts', async () => {
    const jobs = [
      job({ id: 'a', lastResult: { ok: false, message: 'bad' }, consecutiveFailures: 1, nextRunAt: new Date(NOW + 5 * H).toISOString() }),
      job({ id: 'b', running: true }),
      job({ id: 'c', nextRunAt: new Date(NOW + 2 * H).toISOString(), description: 'Cours' }),
      job({ id: 'd', nextRunAt: ago(H) }), // overdue: never "next"
    ];
    stub({}, healthy(jobs));
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await screen.findByText('Jobs en erreur');
    expect(kpi('Jobs en erreur')).toBe('Jobs en erreur1');
    expect(kpi('Jobs en cours')).toBe('Jobs en cours1');
    expect(kpi('Prochain passage')).toBe('Prochain passage2 hc');
    expect(kpi('Comptes connectés')).toBe('Comptes connectés2/2');
  });

  it('"À traiter" lists a failing job, scrolls to its card, and handles an expiring Claude token', async () => {
    const jobs = [job({ id: 'a', description: 'A', lastResult: { ok: false, message: 'claude exited' }, consecutiveFailures: 3 })];
    stub({}, { ...healthy(jobs), claude: { signedIn: true, obtainedAt: '', hasRefresh: false, expired: false, daysLeft: 5 } });
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(<JobsScreen me={me()} clock={() => NOW} />);
    const todo = (await screen.findByText('À traiter')).closest('section')!;
    expect(within(todo).getByText('×3')).toBeTruthy();
    expect(within(todo).getByText('claude exited')).toBeTruthy();
    expect(within(todo).getByText('Expire dans 5 j')).toBeTruthy();
    fireEvent.click(within(todo).getByText('Voir le job'));
    expect(scroll).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(within(todo).getByText('Reconnecter'));
    expect(screen.getByRole('dialog', { name: 'Compte Claude' })).toBeTruthy(); // opens the modal, no scrolling
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('shows nothing to treat when all is well', async () => {
    stub({}, healthy([job({ id: 'a' })]));
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await screen.findByText('Jobs en erreur');
    expect(screen.queryByText('À traiter')).toBeNull();
  });
});

describe('dry run and apply', () => {
  const pair = (dry: Partial<RunnerStatus['jobs'][number]>) => healthy([
    job({ id: 'memory-consolidate', manual: true, nextRunAt: null, ...dry }),
    job({ id: 'memory-consolidate-apply', manual: true, nextRunAt: null, lastResult: null, lastRunAt: null }),
  ]);

  it('is one card with three steps; warns when the dry run is older than 7 days; apply stays enabled and asks first', async () => {
    const calls = stub({ '/ui/runner/jobs/memory-consolidate-apply/run': () => ({ status: 202, body: { started: true } }) }, pair({ lastRunAt: ago(9 * D) }), [
      run(1, 'memory-consolidate', { message: 'dry', notes: ['Topics/a.md'], notesTotal: 4 }),
    ]);
    render(<JobsScreen me={me()} clock={() => NOW} />);
    expect(await screen.findByText('Essai à blanc')).toBeTruthy();
    expect(screen.getByText('Relire')).toBeTruthy();
    expect(screen.getByText(/plus de 7 jours/)).toBeTruthy();
    expect(screen.getAllByText('Topics/a.md')).toHaveLength(2); // step 1 and the runs list
    expect(screen.getAllByText('+3 autres')).toHaveLength(2);
    expect(screen.getAllByRole('heading', { level: 3, name: 'Consolidation de la mémoire' })).toHaveLength(1);
    // the accessible name contains the visible label
    expect(screen.getByRole('button', { name: 'Lancer l’essai : Consolidation de la mémoire' }).textContent).toBe('Lancer l’essai');
    const apply = screen.getByRole('button', { name: 'Appliquer : Consolidation de la mémoire' }) as HTMLButtonElement;
    expect(apply.disabled).toBe(false);
    fireEvent.click(apply);
    expect(screen.getByRole('dialog').textContent).toMatch(/plus de 7 jours/); // the warning is repeated in the confirmation
    expect(posts(calls)).toHaveLength(0);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Lancer' }));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
  });

  it('warns when the dry run never ran or failed, not when it is recent and fine', async () => {
    stub({}, pair({ lastResult: null, lastRunAt: null }));
    const a = render(<JobsScreen me={me()} clock={() => NOW} />);
    expect(await screen.findByText(/n’a pas encore tourné/)).toBeTruthy();
    a.unmount();
    stub({}, pair({ lastRunAt: ago(H), lastResult: { ok: false, message: 'oups' }, consecutiveFailures: 1 }));
    const b = render(<JobsScreen me={me()} clock={() => NOW} />);
    expect(await screen.findByText(/a échoué/)).toBeTruthy();
    b.unmount();
    stub({}, pair({ lastRunAt: ago(H) }));
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await screen.findByText('Essai à blanc');
    expect(screen.queryByText(/n’a pas encore tourné|a échoué|plus de 7 jours/)).toBeNull();
  });

  it('a lone -apply job stays a normal card', async () => {
    stub();
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await screen.findByLabelText(/application$/);
    expect(screen.queryByText('Essai à blanc')).toBeNull();
  });
});

describe('recent runs', () => {
  it('shows 15 rows, then all; the job filter narrows the list', async () => {
    const many = Array.from({ length: 20 }, (_, i) => run(i + 1, i % 2 ? 'a' : 'b'));
    stub({}, healthy([job({ id: 'a', description: 'A' }), job({ id: 'b', description: 'B' })]), many);
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await screen.findByText('Derniers passages');
    expect(screen.getAllByText(/^m\d+$/)).toHaveLength(15);
    fireEvent.click(screen.getByText('Afficher les 20 passages'));
    expect(screen.getAllByText(/^m\d+$/)).toHaveLength(20);
    fireEvent.change(screen.getByLabelText('Job'), { target: { value: 'a' } });
    expect(screen.getAllByText(/^m\d+$/)).toHaveLength(10);
    expect(screen.queryByText(/Afficher les/)).toBeNull();
  });
});

describe('accounts', () => {
  afterEach(() => window.history.replaceState(null, '', '#'));
  const claudeOut = { signedIn: false, obtainedAt: '', hasRefresh: false, expired: false, daysLeft: null };

  it('each tile shows its tone and status text, with a glyph and a state mark', async () => {
    const cases: [RunnerStatus, RegExp, string, string][] = [
      [healthy([job({})]), CLAUDE, 'ok', 'Connecté (renouvellement automatique)'],
      [{ ...healthy([job({})]), claude: { signedIn: true, obtainedAt: '', hasRefresh: false, expired: false, daysLeft: 5 } }, CLAUDE, 'warn', 'Expire dans 5 j'],
      [{ ...healthy([job({})]), claude: claudeOut }, CLAUDE, 'danger', 'Non connecté'],
      [healthy([job({})]), INSTA, 'ok', 'Session valide (@me)'],
      [{ ...base, instagram: { ok: false, username: null, checkedAt: ago(H) } }, INSTA, 'danger', 'Déconnecté'],
      [base, INSTA, 'idle', 'Non vérifié'],
    ];
    for (const [st, name, tone, text] of cases) {
      stub({}, st);
      const { unmount } = render(<JobsScreen me={me()} clock={() => NOW} />);
      const t = await tile(name);
      expect(t.getAttribute('data-tone')).toBe(tone);
      expect(t.textContent).toContain(text);
      expect(t.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2);
      unmount();
    }
  });

  it('nothing opens by itself, even when an account is down', async () => {
    stub({}, { ...base, claude: claudeOut });
    render(<JobsScreen me={me()} clock={() => NOW} />);
    expect((await tile(CLAUDE)).getAttribute('data-tone')).toBe('danger');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a tile opens its dialog; the close button and Escape close it', async () => {
    stub({}, healthy([job({})]));
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await openTile(CLAUDE);
    fireEvent.click(screen.getByRole('button', { name: 'Fermer' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await openTile(INSTA);
    expect(screen.queryByRole('dialog', { name: 'Compte Claude' })).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('focus goes into the dialog and comes back to the tile on close', async () => {
    stub({}, healthy([job({})]));
    render(<JobsScreen me={me()} clock={() => NOW} />);
    const tile = await screen.findByRole('button', { name: CLAUDE });
    tile.focus();
    fireEvent.click(tile);
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.activeElement).toBe(tile);
  });

  it('closing discards the step and any typed value', async () => {
    stub({}, healthy([job({})]));
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await openTile(INSTA);
    fireEvent.click(screen.getByText('Se reconnecter'));
    fireEvent.change(screen.getByLabelText('Nom d’utilisateur'), { target: { value: 'half' } });
    fireEvent.keyDown(window, { key: 'Escape' });
    await openTile(INSTA);
    expect(screen.queryByLabelText('Nom d’utilisateur')).toBeNull(); // first step again
    fireEvent.click(screen.getByText('Se reconnecter'));
    expect((screen.getByLabelText('Nom d’utilisateur') as HTMLInputElement).value).toBe('');
  });

  it('the URL hash opens the dialog on load, and closing clears the hash', async () => {
    window.history.replaceState(null, '', '#claude-account');
    stub({}, healthy([job({})]));
    const { container } = render(<JobsScreen me={me()} clock={() => NOW} />);
    expect(await screen.findByRole('dialog', { name: 'Compte Claude' })).toBeTruthy();
    expect(container.querySelector('#claude-account')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Fermer' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe('');
  });

  it('a status refresh keeps the step and a half-typed value', async () => {
    const calls = stub({ '/ui/runner/auth/ig/check': () => ({ body: { ok: true } }) }, healthy([job({})]));
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await openTile(INSTA);
    fireEvent.click(screen.getByText('Se reconnecter'));
    const user = screen.getByLabelText('Nom d’utilisateur') as HTMLInputElement;
    fireEvent.change(user, { target: { value: 'half' } });
    const before = calls.filter((c) => c.path === '/ui/runner/status.json').length;
    fireEvent.click(screen.getByText('Vérifier maintenant'));
    await waitFor(() => expect(calls.filter((c) => c.path === '/ui/runner/status.json').length).toBeGreaterThan(before));
    expect(screen.getByLabelText('Nom d’utilisateur')).toBe(user); // same node, not remounted
    expect(user.value).toBe('half');
  });
});

describe('clock and filter fallback', () => {
  it('relative times tick with the injected clock', async () => {
    let t = NOW;
    stub({}, healthy([job({ id: 'a', lastRunAt: ago(35 * 60_000), nextRunAt: null })]), []);
    render(<JobsScreen me={me()} clock={() => t} tickMs={20} />);
    expect(await screen.findByText('il y a 35 min')).toBeTruthy();
    t = NOW + 60 * 60_000; // 95 min ago rounds to 2 h
    expect(await screen.findByText('il y a 2 h')).toBeTruthy();
  });

  it('falls back to all jobs when the selected job leaves the runs list', async () => {
    let n = 0;
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response('{"started":true}', { status: 202 });
      if (path === '/ui/runner/runs.json') return new Response(JSON.stringify({ runs: ++n === 1 ? [run(1, 'a'), run(2, 'b')] : [run(2, 'b')] }));
      return new Response(JSON.stringify(healthy([job({ id: 'a' }), job({ id: 'b' })])));
    });
    render(<JobsScreen me={me()} clock={() => NOW} />);
    const sel = (await screen.findByLabelText('Job')) as HTMLSelectElement;
    fireEvent.change(sel, { target: { value: 'a' } });
    expect(screen.queryByText('m2')).toBeNull();
    fireEvent.click(screen.getByLabelText(/: b$/)); // refreshes; "a" is gone from the runs
    await waitFor(() => expect((screen.getByLabelText('Job') as HTMLSelectElement).value).toBe(''));
    expect(screen.getByText('m2')).toBeTruthy();
  });
});

describe('clock after a refresh, KPI note, confirmation title', () => {
  it('a refresh re-reads the clock: a fresh lastRunAt never reads as a future time', async () => {
    let t = NOW;
    vi.stubGlobal('fetch', async (path: string) => {
      await new Promise((r) => setTimeout(r, 30));
      if (path === '/ui/runner/runs.json') return new Response(JSON.stringify({ runs: [] }));
      return new Response(JSON.stringify(healthy([job({ id: 'a', lastRunAt: new Date(NOW + 100_000).toISOString(), nextRunAt: null })])));
    });
    render(<JobsScreen me={me()} clock={() => t} />); // mounted at NOW, no tick yet
    t = NOW + 120_000; // the response lands later than the last tick
    await screen.findByText('Dernier passage');
    expect(screen.queryByText(/^dans /)).toBeNull();
    expect(screen.getByText('à l’instant')).toBeTruthy();
  });

  it('"Comptes connectés" names both accounts when both are bad', async () => {
    stub({}, { ...base, claude: { signedIn: false, obtainedAt: '', hasRefresh: false, expired: false, daysLeft: null } });
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await screen.findByText('Comptes connectés');
    expect(kpi('Comptes connectés')).toBe('Comptes connectés0/2Claude : Non connecté · Instagram non vérifié');
  });

  it('the run confirmation shows the French title, not the raw id', async () => {
    stub();
    render(<JobsScreen me={me()} clock={() => NOW} />);
    fireEvent.click(await screen.findByLabelText(/application$/));
    expect(screen.getByRole('dialog', { name: 'Lancer Consolidation de la mémoire : application ?' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Lancer Consolidation/ }).textContent).not.toMatch(/memory-consolidate-apply/);
  });
});

describe('polish', () => {
  const stepDone = (n: number) => screen.getByRole('heading', { level: 4, name: new RegExp(`^Étape ${n}`) }).closest('li')!.hasAttribute('data-done');
  const twin = (dry: Partial<RunnerStatus['jobs'][number]>, apply: Partial<RunnerStatus['jobs'][number]>) =>
    healthy([job({ id: 'persona-review', manual: true, nextRunAt: null, ...dry }), job({ id: 'persona-review-apply', manual: true, nextRunAt: null, ...apply })]);

  it('marks step 1 done for a fresh ok dry run, step 3 only when the apply ran after it, step 2 never', async () => {
    stub({}, twin({ lastRunAt: ago(2 * H) }, { lastRunAt: ago(H) }));
    const a = render(<JobsScreen me={me()} clock={() => NOW} />);
    await screen.findByText('Essai à blanc');
    expect([stepDone(1), stepDone(2), stepDone(3)]).toEqual([true, false, true]);
    expect(screen.getByRole('heading', { level: 4, name: 'Étape 1 : Essai à blanc (terminée)' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 4, name: 'Étape 2 : Relire' })).toBeTruthy();
    a.unmount();
    stub({}, twin({ lastRunAt: ago(2 * H) }, { lastRunAt: ago(3 * H) })); // apply older than the dry run
    const b = render(<JobsScreen me={me()} clock={() => NOW} />);
    await screen.findByText('Essai à blanc');
    expect([stepDone(1), stepDone(3)]).toEqual([true, false]);
    b.unmount();
    stub({}, twin({ lastRunAt: ago(9 * D) }, { lastRunAt: ago(H) })); // stale dry run
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await screen.findByText('Essai à blanc');
    expect(stepDone(1)).toBe(false);
    expect(screen.getByRole('heading', { level: 4, name: /^Étape 1/ }).textContent).toMatch(/Étape 1/); // number kept for screen readers
  });

  it('a running job exposes "En cours…" in the name of its disabled button', async () => {
    stub({}, healthy([job({ id: 'a', running: true })]));
    render(<JobsScreen me={me()} clock={() => NOW} />);
    const btn = (await screen.findByRole('button', { name: /^En cours… : a$/ })) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it('a step is never done while its own job runs again', async () => {
    stub({}, twin({ lastRunAt: ago(2 * H), running: true }, { lastRunAt: ago(H), running: true }));
    render(<JobsScreen me={me()} clock={() => NOW} />);
    await screen.findByText('Essai à blanc');
    expect([stepDone(1), stepDone(3)]).toEqual([false, false]);
  });

  it('an unparseable dry-run date counts as never run', async () => {
    stub({}, twin({ lastRunAt: 'not-a-date' }, {}));
    render(<JobsScreen me={me()} clock={() => NOW} />);
    expect(await screen.findByText(/n’a pas encore tourné/)).toBeTruthy();
    expect(stepDone(1)).toBe(false);
  });
});

describe('Brouillons (dry runs)', () => {
  const list = { dirs: [
    { dir: 'persona-review-dry', files: [{ name: 'topic-a.md', size: 10, mtime: '2026-06-13T08:00:00Z' }] },
    { dir: 'consolidate-dry', files: [] },
    { dir: 'veille-link-dry', files: [{ name: 'proposals.md', size: 10, mtime: '2026-06-12T08:00:00Z' }] },
  ] };
  const file = (name: string) => ({ name, mtime: '2026-06-13T08:00:00Z', truncated: false, text: '# Titre\n\n**gras** <img src=x onerror=alert(1)>' });
  const withDry = (extra: Record<string, () => { status?: number; body: unknown }> = {}, runList: RunnerRun[] = runs) =>
    stub({
      '/ui/runner/dry-runs.json': () => ({ body: list }),
      '/ui/runner/dry-runs/persona-review-dry/topic-a.md': () => ({ body: file('topic-a.md') }),
      '/ui/runner/dry-runs/veille-link-dry/proposals.md': () => ({ body: file('proposals.md') }),
      ...extra,
    }, base, runList);

  it('lists files per job label; a click opens the viewer as inert text; Escape closes it', async () => {
    withDry();
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByText('topic-a.md'));
    const dlg = await screen.findByRole('dialog');
    expect(await within(dlg).findByText('Titre')).toBeTruthy();
    expect(within(dlg).getByText('gras').tagName).toBe('STRONG');
    expect(dlg.querySelector('img')).toBeNull();
    expect(screen.getAllByText('Revue des personas').length).toBeGreaterThan(0);
    expect(screen.getByText('Liens de veille')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a run note pointing into a dry-run folder opens the same viewer', async () => {
    const r = { ...runs[0]!, notes: ['veille-link-dry/proposals.md', 'other/x.md'] };
    withDry({}, [r]);
    render(<JobsScreen me={me()} />);
    const btns = await screen.findAllByRole('button', { name: 'veille-link-dry/proposals.md' });
    fireEvent.click(btns[0]!);
    expect(await within(await screen.findByRole('dialog')).findByText('Titre')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'other/x.md' })).toBeNull();
  });

  it('a failed read shows an alert in the dialog', async () => {
    withDry({ '/ui/runner/dry-runs/persona-review-dry/topic-a.md': () => ({ status: 404, body: {} }) });
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByText('topic-a.md'));
    expect((await within(await screen.findByRole('dialog')).findByRole('alert')).textContent).toContain('404');
  });

  it('Relire opens the folder of its own job: newest file first, another one a click away', async () => {
    const two = { dirs: [{ dir: 'persona-review-dry', files: [
      { name: 'topic-b.md', size: 10, mtime: '2026-06-14T08:00:00Z' },
      { name: 'topic-a.md', size: 10, mtime: '2026-06-13T08:00:00Z' },
    ] }] };
    const status = healthy([job({ id: 'persona-review', manual: true, nextRunAt: null }), job({ id: 'persona-review-apply', manual: true, nextRunAt: null })]);
    stub({
      '/ui/runner/dry-runs.json': () => ({ body: two }),
      '/ui/runner/dry-runs/persona-review-dry/topic-a.md': () => ({ body: { ...file('topic-a.md'), text: 'Texte A' } }),
      '/ui/runner/dry-runs/persona-review-dry/topic-b.md': () => ({ body: { ...file('topic-b.md'), text: 'Texte B' } }),
    }, status);
    render(<JobsScreen me={me()} clock={() => NOW} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lire les propositions' }));
    const dlg = await screen.findByRole('dialog', { name: 'Revue des personas : propositions' });
    expect(await within(dlg).findByText('Texte B')).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: 'topic-a' }));
    expect(await within(dlg).findByText('Texte A')).toBeTruthy();
    expect(within(dlg).getByRole('button', { name: 'topic-a' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('Relire with no file yet says to run the dry run first', async () => {
    const status = healthy([job({ id: 'memory-consolidate', manual: true, nextRunAt: null }), job({ id: 'memory-consolidate-apply', manual: true, nextRunAt: null })]);
    stub({ '/ui/runner/dry-runs.json': () => ({ body: list }) }, status); // consolidate-dry is empty
    render(<JobsScreen me={me()} clock={() => NOW} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lire les propositions' }));
    expect(await within(await screen.findByRole('dialog')).findByText(/lancez d’abord l’essai/)).toBeTruthy();
  });

  it('a failed listing shows an alert', async () => {
    stub({ '/ui/runner/dry-runs.json': () => ({ status: 500, body: {} }) });
    render(<JobsScreen me={me()} />);
    expect((await screen.findByText(/Brouillons indisponibles/)).getAttribute('role')).toBe('alert');
  });
});

describe('immediate feedback', () => {
  /** fetch that holds `held` until released; everything else goes to the stub. */
  function hold(held: string, body: unknown) {
    const inner = globalThis.fetch;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      if (path !== held) return inner(path, init);
      await gate;
      return new Response(JSON.stringify(body), { status: 202 });
    });
    return () => release();
  }

  it('a started job shows as running at once, before the runner answers', async () => {
    stub();
    const release = hold('/ui/runner/jobs/briefing/run', { started: true });
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByLabelText(/: briefing$/));
    const btn = screen.getByLabelText(/: briefing$/) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe('En cours…');
    release();
    await waitFor(() => expect(screen.getByLabelText(/: briefing$/).textContent).toBe('Lancer'));
  });

  it('a sign-in request in flight spins its own button and disables the others', async () => {
    stub({}, { ...base, instagram: { ok: true, username: 'moi', checkedAt: base.at } });
    const release = hold('/ui/runner/auth/ig/check', { status: 'ok' });
    render(<JobsScreen me={me()} />);
    const dlg = await openTile(INSTA);
    fireEvent.click(within(dlg).getByText('Vérifier maintenant'));
    const check = within(dlg).getByText('Vérifier maintenant').closest('button')!;
    expect(check.disabled).toBe(true);
    expect(check.querySelector('.animate-spin')).toBeTruthy();
    expect((within(dlg).getByText('Oublier la session').closest('button')!).disabled).toBe(true);
    expect(within(dlg).getByText('Oublier la session').closest('button')!.querySelector('.animate-spin')).toBeNull();
    release();
    await waitFor(() => expect(check.disabled).toBe(false));
  });

  it('the whole "À traiter" row is clickable, not only its pill', async () => {
    stub();
    render(<JobsScreen me={me()} />);
    const todo = (await screen.findByText('À traiter')).closest('section')!;
    fireEvent.click(within(todo).getByText('Compte Instagram'));
    expect(screen.getByRole('dialog', { name: 'Compte Instagram' })).toBeTruthy();
  });
});
