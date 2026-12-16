import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { TopicPanel, agendaItemsFor } from './Panel';
import { buildModel } from './engine';
import type { AgendaItem } from '../api';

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
