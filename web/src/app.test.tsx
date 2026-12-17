import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { RollingNumber } from './motion-kit';
import { Rail } from './Rail';
import { AgendaScreen } from './screens/Agenda';
import type { AgendaView } from './api';

const view = (uris: string[]): AgendaView => ({
  today: '2026-06-13',
  horizonDays: 7,
  warnings: [],
  items: uris.map((uri, i) => ({
    title: `Note ${i}`, text: `Item ${i}`, kind: i === 0 ? 'review' : 'due', date: '2026-06-13',
    uri, domain: [], source: 'obsidian', daysUntil: i === 0 ? -2 : 0, high: false,
  })),
});

describe('web components (reduced motion)', () => {
  it('RollingNumber shows the final value, zero-padded', () => {
    render(<RollingNumber value={7} />);
    expect(screen.getByText('07')).toBeTruthy();
  });

  it('Rail hides Jobs and Portfolio unless the runner is available', () => {
    const { rerender } = render(<Rail route="/" runner={false} />);
    expect(screen.queryByLabelText('Jobs')).toBeNull();
    expect(screen.queryByLabelText('Portfolio')).toBeNull();
    expect(screen.getByLabelText('Agenda')).toBeTruthy();
    rerender(<Rail route="/" runner />);
    expect(screen.getByLabelText('Jobs').getAttribute('href')).toBe('/ui/runner/');
    expect(screen.getByLabelText('Portfolio').getAttribute('href')).toBe('/ui/runner/portfolio');
  });

  it('Agenda renders items, links https only and never a javascript: URL', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(view(['notes/a.md', 'javascript:alert(1)', 'https://example.org/m']))));
    const { container } = render(<AgendaScreen />);
    // The item's own text (e.g. a task line), not the note title, two tasks of one note stay distinct.
    await waitFor(() => expect(screen.getByText('Item 0')).toBeTruthy());
    expect(screen.queryByText('Note 0')).toBeNull();
    // 3 items, 1 overdue: "à venir" counts only the other 2.
    expect(screen.getByText('02')).toBeTruthy();
    expect(screen.getByText('01')).toBeTruthy();
    expect(screen.getByText('revue')).toBeTruthy(); // the review kind badge
    expect(screen.getByText('javascript:alert(1)').closest('a')).toBeNull();
    expect(screen.getByText('notes/a.md').closest('a')).toBeNull();
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['https://example.org/m']);
  });
});
