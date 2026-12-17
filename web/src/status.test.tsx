import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Rail } from './Rail';
import { StatusScreen, lastDays } from './screens/Status';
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

describe('Status screen', () => {
  it('renders services, runner and tool stats from fixtures; never shows a credential', async () => {
    const dirty = { ...runner, claude: { ...runner.claude, accessToken: 'sk-ant-LEAK', refreshToken: 'LEAK-2' } };
    stub({ '/ui/api/status': status, '/ui/runner/status.json': dirty });
    const { container } = render(<StatusScreen me={me({})} />);
    await waitFor(() => expect(screen.getByText('Ouvrir la console runner').getAttribute('href')).toBe('/ui/runner/'));
    expect(screen.getByText('3/4')).toBeTruthy(); // up / total, no unverified state
    expect(screen.queryByText('non vérifié')).toBeNull();
    expect(screen.getByText('en échec')).toBeTruthy(); // the reason (HTTP n, clé refusée, …) sits below
    expect(screen.getByText('API 4870/5000 restantes')).toBeTruthy();
    expect(screen.getByText('$1.50')).toBeTruthy();
    expect(screen.getByText('Coût ≈, 30 j')).toBeTruthy();
    expect(screen.getByText('erreur ×2')).toBeTruthy();
    expect(screen.getByText('manuel')).toBeTruthy();
    expect(screen.getByText('search_knowledge')).toBeTruthy();
    expect(screen.getByRole('img', { name: /Appels d’outils du brain par jour.*40 appels sur 30 jours/ })).toBeTruthy();
    expect(container.textContent).not.toMatch(/LEAK|sk-ant|accessToken/);
    expect(container.querySelectorAll('th[scope="col"]').length).toBeGreaterThan(5);
    expect(container.querySelector('caption')).toBeTruthy();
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

  it('account cards link to the runner console sign-in: "Reconnecter" when down, "Gérer" when fine', async () => {
    const igDown = { ...runner, instagram: { ok: false, username: null, checkedAt: '2026-06-13T09:00:00Z' } };
    stub({ '/ui/api/status': status, '/ui/runner/status.json': igDown });
    render(<StatusScreen me={me({})} />);
    expect((await screen.findByText('Reconnecter →')).getAttribute('href')).toBe('/ui/runner/#instagram-account');
    expect(screen.getByText('Gérer').getAttribute('href')).toBe('/ui/runner/#claude-account');
  });

  it('shows a failed job message visibly under its state', async () => {
    stub({ '/ui/api/status': status, '/ui/runner/status.json': runner });
    render(<StatusScreen me={me({})} />);
    const msg = await screen.findByText('boom');
    expect(msg.getAttribute('title')).toBe('boom');
  });

  it('Instagram: a failed check is "Déconnecté", an unchecked one "Non vérifié"', async () => {
    const failed = { ...runner, instagram: { ok: false, username: null, checkedAt: '2026-06-13T09:00:00Z' } };
    stub({ '/ui/api/status': status, '/ui/runner/status.json': failed });
    const { unmount } = render(<StatusScreen me={me({})} />);
    expect((await screen.findByText(/^Déconnecté/)).textContent).toMatch(/vérifié/);
    unmount();
    stub({ '/ui/api/status': status, '/ui/runner/status.json': { ...runner, instagram: { ok: false, username: null, checkedAt: null } } });
    render(<StatusScreen me={me({})} />);
    expect(await screen.findByText('Non vérifié')).toBeTruthy();
  });

  it('Claude expired with a refresh token says it renews on the next run', async () => {
    stub({ '/ui/api/status': status, '/ui/runner/status.json': { ...runner, claude: { ...runner.claude, expired: true } } });
    render(<StatusScreen me={me({})} />);
    expect(await screen.findByText('Jeton expiré, renouvellement au prochain run')).toBeTruthy();
  });

  it('shows the runner section as unavailable when its fetch fails, the rest still renders', async () => {
    stub({ '/ui/api/status': status, '/ui/runner/status.json': 502 });
    render(<StatusScreen me={me({})} />);
    await waitFor(() => expect(screen.getByText(/Runner indisponible : ses jobs/)).toBeTruthy());
    expect(screen.getByText('obsidian')).toBeTruthy();
  });

  it('does not call the runner when me.runner is false', async () => {
    stub({ '/ui/api/status': status });
    render(<StatusScreen me={me({ runner: false })} />);
    await waitFor(() => expect(screen.getByText(/Runner indisponible : ses jobs/)).toBeTruthy());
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
