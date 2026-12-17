import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { EmptyPanel, Panel, TopicPanel, agendaItemsFor } from './Panel';
import { buildModel } from './engine';
import type { AgendaItem, AgendaView } from '../api';

const model = buildModel({ nodes: [{ id: 'topic:a', type: 'topic', label: 'Alpha', slug: 'a' }], edges: [] }, () => 0.5);
const topic = {
  slug: 'a', label: 'Alpha', sensitivity: 'normal', persona: null, routes_when: null, tags: [],
  sources: [
    { adapterId: 'obsidian', available: true, count: 3, items: [
      { title: 'Évil', uri: 'javascript:alert(1)', excerpt: '' },
      { title: 'Data', uri: 'data:text/html,<script>1</script>', excerpt: '' },
      { title: 'Note', uri: 'a/note.md', excerpt: '' },
    ] },
    { adapterId: 'paperless', available: true, count: 1, items: [{ title: 'Doc', uri: 'https://p.example/d/1', excerpt: '' }] },
  ],
};

describe('graph drill-down', () => {
  it('links only http(s) URLs; javascript:, data: and vault paths stay text', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(topic)));
    const { container } = render(<TopicPanel node={model.byId['topic:a']!} model={model} agenda={[]} onSelect={() => {}} />);
    await waitFor(() => expect(screen.getByText(/^Doc/)).toBeTruthy());
    expect([...container.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://p.example/d/1']);
    expect(screen.getByText('javascript:alert(1)').closest('a')).toBeNull();
    expect(container.innerHTML).not.toMatch(/href="(javascript|data):/i);
  });

  it('agendaItemsFor sweeps descendants but not look-alike slugs', () => {
    const it = (domain: string[]) => ({ domain }) as AgendaItem;
    const items = [it(['a']), it(['a/b']), it(['ab']), it([])];
    expect(agendaItemsFor(items, 'a')).toHaveLength(2);
    expect(agendaItemsFor(items, null)).toHaveLength(4);
  });
});

describe('empty panel', () => {
  const view = (o: Partial<AgendaView> = {}): AgendaView => ({ today: '2026-06-13', horizonDays: 7, warnings: ['github off'], items: [], ...o });
  it('shows an agenda error instead of loading forever', () => {
    render(<EmptyPanel agenda={null} agendaError="/ui/api/agenda: 500" model={model} onSelect={() => {}} />);
    expect(screen.getByRole('alert').textContent).toContain('500');
    expect(screen.queryByRole('status')).toBeNull();
  });
  it('shows the horizon caption, warnings and "text — title" for task kinds', () => {
    const item = (kind: AgendaItem['kind']) => ({ title: 'Note T', text: `Texte ${kind}`, kind, date: '2026-06-13', uri: 'n.md', domain: [], source: 'obsidian', daysUntil: 0, high: false }) as AgendaItem;
    render(<EmptyPanel agenda={view({ items: [item('task'), item('due')] })} model={model} onSelect={() => {}} />);
    expect(screen.getByText(/7 prochains jours/)).toBeTruthy();
    expect(screen.getByText('github off')).toBeTruthy();
    expect(screen.getByText('Texte task — Note T')).toBeTruthy();
    expect(screen.getByText('Texte due')).toBeTruthy();
  });
});

describe('panel polish', () => {
  const m2 = buildModel({ nodes: [{ id: 'topic:a', type: 'topic', label: 'Alpha', slug: 'a' }, { id: 'topic:a/b', type: 'topic', label: 'Beta', slug: 'a/b' }], edges: [] }, () => 0.5);
  it('renders a sub-topic row with an icon and no › character', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ ...topic, sources: [] })));
    render(<TopicPanel node={m2.byId['topic:a']!} model={m2} agenda={[]} onSelect={() => {}} />);
    const row = (await screen.findByText('Beta')).closest('button')!;
    expect(row.textContent).not.toContain('›');
    expect(row.textContent).toContain('a/b');
    expect(row.querySelector('svg')).toBeTruthy();
  });
  it('Panel renders for a topic node and for no selection', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ ...topic, sources: [] })));
    const { rerender } = render(<Panel model={m2} selectedId={null} agenda={null} onSelect={() => {}} />);
    expect(screen.getByText('À suivre')).toBeTruthy();
    rerender(<Panel model={m2} selectedId="topic:a" agenda={null} onSelect={() => {}} />);
    expect(await screen.findByText('Sous-sujets')).toBeTruthy();
    expect(screen.queryByText('À suivre')).toBeNull();
  });
});
