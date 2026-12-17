import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Rail } from './Rail';
import { StatusScreen, explain, lastDays } from './screens/Status';
import type { Me, RunnerStatus, StatusView } from './api';

const status: StatusView = {
  brain: { version: '0.1.0', startedAt: '2026-06-01T00:00:00Z', uptimeSec: 90_000 },
  services: [
    { id: 'obsidian', external: false, capabilities: ['search', 'read'], probe: { ok: true, ms: 12 } },
    { id: 'github', external: true, capabilities: ['search'], probe: { ok: true, ms: 80, detail: 'API 4870/5000 restantes' } },
    { id: 'paperless', external: true, capabilities: ['search'], probe: { ok: false, ms: 5000, detail: 'délai dépassé' } },
    { id: 'plain', external: true, capabilities: [], probe: { ok: true, ms: 3 } },
  ],
  ntfy: true,
  memory: { enabled: true, notes: 321 },
  tools: {
    days: 30,
    byTool: [{ tool: 'search_knowledge', calls: 40, errors: 2, avgMs: 150, maxMs: 900 }],
    byClient: [{ client: 'claude-ai', calls: 40, errors: 2 }],
    daily: lastDays('2026-06-13', 30).map((day, i) => ({ day, calls: i === 29 ? 40 : 0, errors: i === 29 ? 2 : 0 })),
  },
};
const runner: RunnerStatus = {
  at: '2026-06-13T10:00:00Z',
  jobs: [
    { id: 'briefing', description: '', running: false, manual: false, schedule: 'chaque jour', nextRunAt: '2026-06-14T06:00:00Z', lastRunAt: '2026-06-13T06:00:00Z', lastResult: { ok: false, message: 'boom' }, consecutiveFailures: 2 },
    { id: 'persona-review', description: '', running: false, manual: true, schedule: '', nextRunAt: null, lastRunAt: null, lastResult: null, consecutiveFailures: 0 },
  ],
  claude: { signedIn: true, obtainedAt: '', hasRefresh: true, expired: false, daysLeft: 20 },
  instagram: { ok: true, username: 'someone', checkedAt: null },
  spend30: { briefing: { runs: 5, ms: 120_000, calls: 5, turns: 9, tokensIn: 1000, tokensOut: 500, costUsd: 1.5 } },
  daily: [{ day: '2026-06-13', runs: 5, ms: 120_000, tokensIn: 1000, tokensOut: 500, costUsd: 1.5 }],
};

function stub(routes: Record<string, unknown | number>) {
  vi.stubGlobal('fetch', async (path: string) => {
    const r = routes[path];
    if (typeof r === 'number') return new Response('{}', { status: r });
    return new Response(JSON.stringify(r ?? {}), { status: r === undefined ? 404 : 200 });
  });
}
const me = (o: Partial<Me>): Me => ({ unscoped: true, runner: true, scope: null, ...o });

afterEach(() => vi.unstubAllGlobals());

const link = (name: string) => screen.getByText(name).closest('a');
const igDown = { ...runner, instagram: { ok: false, username: null, checkedAt: '2026-06-13T09:00:00Z' } };

describe('Status screen', () => {
  it('renders services, runner and tool stats from fixtures; never shows a credential', async () => {
    const dirty = { ...runner, claude: { ...runner.claude, accessToken: 'sk-ant-LEAK', refreshToken: 'LEAK-2' } };
    stub({ '/ui/api/status': status, '/ui/runner/status.json': dirty });
    const { container } = render(<StatusScreen me={me({})} />);
    await screen.findByText('Claude');
    expect(screen.queryByText('non vérifié')).toBeNull();
    expect(screen.getByText('en échec')).toBeTruthy(); // the reason (HTTP n, clé refusée, …) sits below
    expect(screen.getByText('délai dépassé')).toBeTruthy();
    expect(screen.getByText('API 4870/5000 restantes')).toBeTruthy();
    expect(screen.getAllByText('local').length).toBe(1);
    expect(screen.getAllByText('externe').length).toBe(3);
    expect(screen.getAllByText('$1.50').length).toBeGreaterThan(0);
    expect(screen.getByText('Coût ≈, 30 j')).toBeTruthy();
    expect(screen.getByText('search_knowledge')).toBeTruthy();
    expect(screen.getByRole('img', { name: /Appels d’outils du brain par jour.*40 appels sur 30 jours/ })).toBeTruthy();
    expect(container.textContent).not.toMatch(/LEAK|sk-ant|accessToken/);
  });

  it('a source tile opens its details: probable cause and journal; ⓘ when fine, ⚠ when failing', async () => {
    const at = '2026-06-13T10:00:00Z';
    const view = { ...status, services: [
      { id: 'obsidian', external: false, capabilities: ['search'], probe: { ok: true, ms: 12, at }, events: [] },
      { id: 'immich', external: true, capabilities: ['search'], probe: { ok: false, ms: 40, detail: 'HTTP 403', at }, events: [
        { at, kind: 'probe' as const, ok: false, detail: 'HTTP 403' },
        { at: '2026-06-13T09:00:00Z', kind: 'search' as const, ok: false, detail: 'erreur' },
      ] },
    ] };
    stub({ '/ui/api/status': view });
    render(<StatusScreen me={me({ runner: false })} />);
    const bad = await screen.findByRole('button', { name: 'Détails : immich' });
    expect(bad.className).toMatch(/text-danger/);
    expect(screen.getByRole('button', { name: 'Détails : obsidian' }).className).not.toMatch(/text-danger/);
    fireEvent.click(bad);
    const dlg = screen.getByRole('dialog', { name: 'Détails : immich' });
    expect(within(dlg).getByText('Cause probable')).toBeTruthy();
    expect(within(dlg).getAllByText(/n’a pas le droit/).length).toBeGreaterThan(0);
    expect(within(dlg).getByText('Recherche')).toBeTruthy();
    fireEvent.click(within(dlg).getByLabelText('Fermer'));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Détails : obsidian' }));
    expect(screen.getByText('Aucun incident depuis le démarrage du brain.')).toBeTruthy();
    expect(screen.queryByText('Cause probable')).toBeNull();
  });

  it('explains every safe failure form, and nothing else', () => {
    for (const d of ['HTTP 401', 'clé refusée', 'HTTP 403', 'HTTP 404', 'HTTP 429', 'HTTP 502', 'délai dépassé', 'injoignable']) expect(explain(d)).toBeTruthy();
    expect(explain('erreur')).toBeNull();
    expect(explain(undefined)).toBeNull();
  });

  it('has no per-job table and no "Jobs en erreur" KPI (that is the Jobs screen)', async () => {
    stub({ '/ui/api/status': status, '/ui/runner/status.json': runner });
    const { container } = render(<StatusScreen me={me({})} />);
    await screen.findByText('Claude');
    expect(container.querySelector('table')).toBeNull();
    expect(screen.queryByText('Jobs en erreur')).toBeNull();
    expect(screen.queryByText('Gérer les jobs')).toBeNull();
    expect(screen.queryByText('erreur ×2')).toBeNull();
  });

  it('counts operational services: 5 adapters (1 failing) + Claude + Instagram; the Jobs tile is a link, not a service', async () => {
    const withRunner = { ...status, services: [...status.services, { id: 'runner', external: false, capabilities: ['search'], probe: { ok: true, ms: 6 } }] };
    stub({ '/ui/api/status': withRunner, '/ui/runner/status.json': runner });
    render(<StatusScreen me={me({})} />);
    await screen.findByText('Claude');
    expect(screen.getByText('6/7')).toBeTruthy();
    expect(screen.getAllByText(/^runner$/i).length).toBe(1); // the brain's own runner adapter is not listed twice
  });

  it('hovering a bar shows its day and value; leaving the chart hides it', async () => {
    stub({ '/ui/api/status': status, '/ui/runner/status.json': runner });
    render(<StatusScreen me={me({})} />);
    const chart = await screen.findByRole('img', { name: /Appels d’outils du brain par jour/ });
    const bars = chart.querySelectorAll(':scope > g');
    fireEvent.pointerEnter(bars[bars.length - 1]!);
    expect(screen.getByRole('tooltip').textContent).toMatch(/13 juin.*40.*2 en erreur/);
    fireEvent.pointerLeave(chart);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('a source tile links to its node on the graph', async () => {
    stub({ '/ui/api/status': status, '/ui/runner/status.json': runner });
    render(<StatusScreen me={me({})} />);
    await screen.findByText('Claude');
    expect(link('obsidian')!.getAttribute('href')).toBe('/ui/graph#adapter:obsidian');
    expect(link('paperless')!.getAttribute('href')).toBe('/ui/graph#adapter:paperless');
  });

  it('the Jobs tile links to Jobs and counts failing jobs; without any it says so', async () => {
    stub({ '/ui/api/status': status, '/ui/runner/status.json': runner });
    const { unmount } = render(<StatusScreen me={me({})} />);
    await screen.findByText('1 en erreur sur 2');
    expect(link('Jobs')!.getAttribute('href')).toBe('/ui/jobs');
    unmount();
    const fine = { ...runner, jobs: runner.jobs.map((j) => ({ ...j, lastResult: null, consecutiveFailures: 0 })) };
    stub({ '/ui/api/status': status, '/ui/runner/status.json': fine });
    render(<StatusScreen me={me({})} />);
    await screen.findByText('2 jobs, aucun en erreur');
    expect(screen.queryByText(/en erreur sur/)).toBeNull();
  });

  it('Claude and Instagram tiles link to their account on Jobs and show the state', async () => {
    stub({ '/ui/api/status': status, '/ui/runner/status.json': runner });
    const { unmount } = render(<StatusScreen me={me({})} />);
    await screen.findByText('Connecté (renouvellement automatique)');
    expect(link('Claude')!.getAttribute('href')).toBe('/ui/jobs#claude-account');
    expect(link('Instagram')!.getAttribute('href')).toBe('/ui/jobs#instagram-account');
    expect(screen.getByText('Session valide (@someone)')).toBeTruthy();
    unmount();
    stub({ '/ui/api/status': status, '/ui/runner/status.json': igDown });
    const again = render(<StatusScreen me={me({})} />);
    expect((await screen.findByText(/^Déconnecté/)).textContent).toMatch(/vérifié/);
    again.unmount();
    stub({ '/ui/api/status': status, '/ui/runner/status.json': { ...runner, instagram: { ok: false, username: null, checkedAt: null } } });
    render(<StatusScreen me={me({})} />);
    expect(await screen.findByText('Non vérifié')).toBeTruthy();
  });

  it('Claude expired with a refresh token says it renews on the next run', async () => {
    stub({ '/ui/api/status': status, '/ui/runner/status.json': { ...runner, claude: { ...runner.claude, expired: true } } });
    render(<StatusScreen me={me({})} />);
    expect(await screen.findByText('Jeton expiré, renouvellement au prochain run')).toBeTruthy();
  });

  it('"Par job" lists French titles with their cost, highest first', async () => {
    const spend = {
      'daily-briefing': { runs: 1, ms: 30_000, calls: 1, turns: 1, tokensIn: 100, tokensOut: 50, costUsd: 0.25 },
      'investment-audit': { runs: 4, ms: 240_000, calls: 4, turns: 8, tokensIn: 20_000, tokensOut: 5_000, costUsd: 3.5 },
      ghost: { runs: 2, ms: 1000, calls: 2, turns: 2, tokensIn: 0, tokensOut: 0, costUsd: 1 },
    };
    const jobs = [...runner.jobs, ...['daily-briefing', 'investment-audit'].map((id) => ({ ...runner.jobs[1]!, id }))];
    stub({ '/ui/api/status': status, '/ui/runner/status.json': { ...runner, jobs, spend30: spend } });
    render(<StatusScreen me={me({})} />);
    const first = await screen.findByText('Audit du portefeuille');
    const names = [...first.closest('ul')!.querySelectorAll('li > div > span:first-child')].map((e) => e.textContent);
    expect(names).toEqual(['Audit du portefeuille', 'ghost', 'Briefing du jour']);
    expect(first.closest('li')!.textContent).toMatch(/\$3\.50 · 25 k tokens/);
    expect(first.closest('li')!.textContent).not.toMatch(/passage/); // runs and minutes stay on the Jobs cards
  });

  it('runner failed: the Jobs tile says so, no account tiles, consumption explains, the rest renders', async () => {
    stub({ '/ui/api/status': status, '/ui/runner/status.json': 502 });
    render(<StatusScreen me={me({})} />);
    await waitFor(() => expect(screen.getByText(/Runner indisponible : ses jobs/)).toBeTruthy());
    expect(link('Jobs')!.textContent).toMatch(/Runner indisponible$/);
    expect(screen.queryByText('Claude')).toBeNull();
    expect(screen.queryByText('Instagram')).toBeNull();
    expect(screen.getByText('obsidian')).toBeTruthy();
    expect(screen.getByRole('img', { name: /Appels d’outils du brain par jour/ })).toBeTruthy();
  });

  it('does not call the runner when me.runner is false; its tile is not a link and there is no consumption section', async () => {
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (path: string) => (fetched.push(path), new Response(JSON.stringify(status))));
    render(<StatusScreen me={me({ runner: false })} />);
    expect(await screen.findByText('Non disponible pour cette session')).toBeTruthy();
    expect(screen.getByText('Jobs', { selector: 'span' }).closest('a')).toBeNull();
    expect(screen.queryByText(/consommation sur 30 jours/)).toBeNull();
    expect(screen.getByText('3/4')).toBeTruthy(); // 4 adapters, 1 failing: the idle Jobs tile does not count against the services
    expect(fetched.some((p) => p.includes('/ui/runner'))).toBe(false);
  });

  it('a failed /ui/api/me makes the runner section unavailable, not a loader forever', async () => {
    stub({ '/ui/api/status': status });
    render(<StatusScreen me={null} meFailed />);
    await waitFor(() => expect(screen.getByText(/Runner indisponible : ses jobs/)).toBeTruthy());
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('an all-zero series prints "aucune donnée", never "max 1"', async () => {
    const zero = { ...status, tools: { ...status.tools, daily: status.tools.daily.map((d) => ({ ...d, calls: 0, errors: 0 })) } };
    stub({ '/ui/api/status': zero, '/ui/runner/status.json': { ...runner, daily: [] } });
    const { container } = render(<StatusScreen me={me({})} />);
    await waitFor(() => expect(screen.getAllByText('aucune donnée').length).toBe(2));
    expect(container.textContent).not.toMatch(/max 1\b/);
  });

  it('a scoped session (403) gets a short message, not a crash', async () => {
    stub({ '/ui/api/status': 403 });
    render(<StatusScreen me={me({ unscoped: false, runner: false })} />);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/réservée aux sessions complètes/));
  });
});

describe('Rail status item', () => {
  it('shows Statut only for unscoped sessions', () => {
    const { rerender } = render(<Rail route="/" runner={false} />);
    expect(screen.queryByLabelText('Statut')).toBeNull();
    rerender(<Rail route="/" runner={false} status />);
    expect(screen.getByLabelText('Statut').getAttribute('href')).toBe('/ui/status');
  });
});
