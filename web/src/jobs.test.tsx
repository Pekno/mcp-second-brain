import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Rail } from './Rail';
import { JobsScreen } from './screens/Jobs';
import type { Me, RunnerRun, RunnerStatus } from './api';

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
function stub(handlers: Record<string, () => { status?: number; body: unknown }> = {}, initial: RunnerStatus = base) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    calls.push({ path, init });
    const h = handlers[path];
    if (h) {
      const r = h();
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }
    if (path === '/ui/runner/status.json') return new Response(JSON.stringify(initial));
    if (path === '/ui/runner/runs.json') return new Response(JSON.stringify({ runs }));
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
    fireEvent.click(await screen.findByLabelText('Lancer briefing'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    const p = posts(calls)[0]!;
    expect(p.path).toBe('/ui/runner/jobs/briefing/run');
    expect((p.init!.headers as Record<string, string>)['X-SB-Action']).toBe('1');
    await waitFor(() => expect(calls.filter((c) => c.path === '/ui/runner/status.json').length).toBeGreaterThan(1));
  });

  it('a 409 shows that the job is already running', async () => {
    stub({ '/ui/runner/jobs/briefing/run': () => ({ status: 409, body: { started: false } }) });
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByLabelText('Lancer briefing'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/déjà en cours/);
  });

  it('a running job disables its button and the screen polls until it ends', async () => {
    let n = 0;
    const calls = stub({
      '/ui/runner/status.json': () => ({ body: { ...base, jobs: [job({ running: ++n < 3 })] } }),
    });
    render(<JobsScreen me={me()} pollMs={20} />);
    expect(((await screen.findByLabelText('Lancer briefing')) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(((screen.getByLabelText('Lancer briefing')) as HTMLButtonElement).disabled).toBe(false));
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
      const call = ++n;
      if (call === 1) return new Response(JSON.stringify(two));
      if (call === 2) {
        await new Promise((r) => setTimeout(r, 120)); // older request, answers last
        return new Response(JSON.stringify({ ...two, jobs: [job({ id: 'a', description: 'STALE' })] }));
      }
      return new Response(JSON.stringify({ ...two, jobs: [job({ id: 'a', description: 'FRESH' })] }));
    });
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByLabelText('Lancer a'));
    await waitFor(() => expect(n).toBe(2));
    fireEvent.click(screen.getByLabelText('Lancer b'));
    expect(await screen.findByText('FRESH')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 250));
    expect(screen.queryByText('STALE')).toBeNull();
    expect(screen.getByText('FRESH')).toBeTruthy();
  });

  it('stops polling on unmount', async () => {
    const calls = stub({ '/ui/runner/status.json': () => ({ body: { ...base, jobs: [job({ running: true })] } }) });
    const { unmount } = render(<JobsScreen me={me()} pollMs={10} />);
    await screen.findByLabelText('Lancer briefing');
    unmount();
    await new Promise((r) => setTimeout(r, 30));
    const seen = calls.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(calls.length).toBe(seen);
  });

  it('an -apply job asks for confirmation in-app before posting', async () => {
    const calls = stub({ '/ui/runner/jobs/memory-consolidate-apply/run': () => ({ status: 202, body: { started: true } }) });
    render(<JobsScreen me={me()} />);
    const opener = await screen.findByLabelText('Lancer memory-consolidate-apply');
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
    fireEvent.click(screen.getByLabelText('Lancer memory-consolidate-apply'));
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

describe('Claude account', () => {
  it('start shows the link, then the code step posts the code and clears the field', async () => {
    const calls = stub({
      '/ui/runner/auth/claude/start': () => ({ body: { url: 'https://claude.ai/oauth/authorize?x=1' } }),
      '/ui/runner/auth/claude/code': () => ({ body: { ok: true } }),
    });
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByText('Se reconnecter'));
    const link = await screen.findByText('https://claude.ai/oauth/authorize?x=1');
    expect(link.closest('a')?.getAttribute('rel')).toMatch(/noopener/);
    fireEvent.click(screen.getByText('J’ai le code'));
    const field = screen.getByLabelText(/Collez le code/) as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(field.autocomplete).toBe('off');
    fireEvent.change(field, { target: { value: 'abc#123' } });
    fireEvent.click(screen.getByText('Valider'));
    expect(field.value).toBe('');
    await waitFor(() => expect(posts(calls).some((c) => c.path === '/ui/runner/auth/claude/code' && c.init!.body === JSON.stringify({ code: 'abc#123' }))).toBe(true));
    await waitFor(() => expect(screen.getByText('Se reconnecter')).toBeTruthy()); // back to idle
  });

  it('shows the plain-HTTP refusal as a clear notice', async () => {
    stub({ '/ui/runner/auth/claude/start': () => ({ status: 403, body: { error: 'Credentials over plain HTTP refused. Front brain-mcp with TLS.' } }) });
    render(<JobsScreen me={me()} />);
    fireEvent.click(await screen.findByText('Se reconnecter'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/refuse de recevoir des identifiants en HTTP/);
  });

  it('manual token field is password-typed, cleared after submit; sign out asks first', async () => {
    const calls = stub({
      '/ui/runner/auth/claude/token': () => ({ status: 400, body: { error: 'Token invalide' } }),
      '/ui/runner/auth/claude/signout': () => ({ body: { ok: true } }),
    });
    render(<JobsScreen me={me()} />);
    const field = (await screen.findByLabelText('Jeton setup-token')) as HTMLInputElement;
    expect(field.type).toBe('password');
    fireEvent.change(field, { target: { value: 'sk-ant-oat01-zzz' } });
    fireEvent.submit(field.closest('form')!);
    expect(field.value).toBe('');
    expect((await screen.findByText('Token invalide')).getAttribute('role')).toBe('alert');
    expect(posts(calls).find((c) => c.path.endsWith('claude/token'))!.init!.body).toBe(JSON.stringify({ token: 'sk-ant-oat01-zzz' }));
    fireEvent.click(screen.getByText('Se déconnecter'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(posts(calls).some((c) => c.path.endsWith('signout'))).toBe(false);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Se déconnecter' }));
    await waitFor(() => expect(posts(calls).some((c) => c.path.endsWith('signout'))).toBe(true));
  });
});

describe('Instagram account', () => {
  it('login with credentials moves to the code step; the password is password-typed and cleared', async () => {
    const calls = stub({
      '/ui/runner/auth/ig/login': () => ({ body: { status: 'code_required', kind: '2fa' } }),
      '/ui/runner/auth/ig/code': () => ({ body: { status: 'ok', username: 'me' } }),
    });
    render(<JobsScreen me={me()} />);
    const user = (await screen.findByLabelText('Nom d’utilisateur')) as HTMLInputElement;
    const pass = screen.getByLabelText('Mot de passe') as HTMLInputElement;
    expect(pass.type).toBe('password');
    expect(pass.autocomplete).toBe('off');
    fireEvent.change(user, { target: { value: 'moi' } });
    fireEvent.change(pass, { target: { value: 'hunter2' } });
    fireEvent.click(screen.getByText('Se connecter'));
    expect(pass.value).toBe('');
    const code = (await screen.findByLabelText(/Double authentification/)) as HTMLInputElement;
    expect(code.type).toBe('password');
    const login = posts(calls).find((c) => c.path === '/ui/runner/auth/ig/login')!;
    expect(login.init!.body).toBe(JSON.stringify({ username: 'moi', password: 'hunter2' }));
    expect(login.path).toBe('/ui/runner/auth/ig/login');
    fireEvent.change(code, { target: { value: '123456' } });
    fireEvent.click(screen.getByText('Valider'));
    expect(code.value).toBe('');
    await waitFor(() => expect(posts(calls).find((c) => c.path === '/ui/runner/auth/ig/code')?.init?.body).toBe(JSON.stringify({ code: '123456' })));
    await waitFor(() => expect(screen.queryByLabelText(/Double authentification/)).toBeNull());
  });

  it('shows the runner message on a failed login, and never puts credentials in the URL', async () => {
    const calls = stub({ '/ui/runner/auth/ig/login': () => ({ body: { status: 'error', message: 'Mauvais mot de passe' } }) });
    render(<JobsScreen me={me()} />);
    fireEvent.change(await screen.findByLabelText('Nom d’utilisateur'), { target: { value: 'moi' } });
    fireEvent.change(screen.getByLabelText('Mot de passe'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByText('Se connecter'));
    expect(await screen.findByText('Mauvais mot de passe')).toBeTruthy();
    expect(calls.every((c) => !/moi|pw/.test(c.path))).toBe(true);
  });

  it('cookie fallback posts the sessionid; "Oublier" only after confirmation', async () => {
    const calls = stub(
      { '/ui/runner/auth/ig/check': () => ({ body: { ok: true } }), '/ui/runner/auth/ig/login': () => ({ body: { status: 'ok', username: 'me' } }), '/ui/runner/auth/ig/forget': () => ({ body: { ok: true } }) },
      { ...base, instagram: { ok: true, username: 'me', checkedAt: null } },
    );
    render(<JobsScreen me={me()} />);
    const cookie = (await screen.findByLabelText('Cookie sessionid')) as HTMLInputElement;
    expect(cookie.type).toBe('password');
    fireEvent.change(cookie, { target: { value: 'sid123' } });
    fireEvent.submit(cookie.closest('form')!);
    expect(cookie.value).toBe('');
    await waitFor(() => expect(posts(calls).find((c) => c.path.endsWith('ig/login'))?.init?.body).toBe(JSON.stringify({ sessionid: 'sid123' })));
    fireEvent.click(screen.getByText('Vérifier maintenant'));
    await waitFor(() => expect(posts(calls).some((c) => c.path === '/ui/runner/auth/ig/check')).toBe(true));
    fireEvent.click(screen.getByText('Oublier la session'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(posts(calls).some((c) => c.path.endsWith('forget'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Oublier' }));
    await waitFor(() => expect(posts(calls).some((c) => c.path === '/ui/runner/auth/ig/forget')).toBe(true));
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
