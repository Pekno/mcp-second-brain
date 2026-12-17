import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { RollingNumber } from './motion-kit';
import { Rail } from './Rail';
import { AgendaScreen, addDays, nowIndex, relDays } from './screens/Agenda';
import type { AgendaItem, AgendaView } from './api';

const view = (uris: string[]): AgendaView => ({
  today: '2026-06-13',
  horizonDays: 7,
  warnings: [],
  items: uris.map((uri, i) => ({
    title: `Note ${i}`, text: `Item ${i}`, kind: i === 0 ? 'review' : 'due', date: i === 0 ? '2026-06-11' : '2026-06-13',
    uri, domain: [], source: 'obsidian', daysUntil: i === 0 ? -2 : 0, high: false,
  })),
});

describe('agenda helpers', () => {
  const at = (time?: string) => ({ time } as AgendaItem);

  it('steps calendar days across months and years, and words them relative to today', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect([-3, -1, 0, 1, 4].map(relDays)).toEqual(['il y a 3 jours', 'hier', 'aujourd’hui', 'demain', 'dans 4 jours']);
  });

  it('puts the now line before the first timed item still to come', () => {
    const timed = [at('09:00'), at('14:30'), at('18:00')];
    expect(nowIndex(timed, '08:59')).toBe(0);
    expect(nowIndex(timed, '14:30')).toBe(2); // an item starting this minute is under way, so past the line
    expect(nowIndex(timed, '23:00')).toBe(3);
  });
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
    expect(screen.getByLabelText('Jobs').getAttribute('href')).toBe('/ui/jobs');
    expect(screen.getByLabelText('Portfolio').getAttribute('href')).toBe('/ui/portfolio');
  });

  it('Agenda renders items, links https only and never a javascript: URL', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(view(['notes/a.md', 'javascript:alert(1)', 'https://example.org/m']))));
    const { container } = render(<AgendaScreen />);
    // The item's own text (e.g. a task line), not the note title, two tasks of one note stay distinct.
    await waitFor(() => expect(screen.getByText('Item 0')).toBeTruthy());
    expect(screen.queryByText('Note 0')).toBeNull();
    // 3 items, 1 overdue: today's hero counts only the other 2; the overdue one sits in its own card, dated.
    expect(screen.getByText('02')).toBeTruthy();
    expect(screen.getByText('En retard')).toBeTruthy();
    expect(screen.getByText('il y a 2 jours · 11 juin')).toBeTruthy();
    expect(screen.getByLabelText('1 en retard')).toBeTruthy();
    expect(screen.getByText('revue')).toBeTruthy(); // the review kind badge
    expect(screen.getByText('javascript:alert(1)').closest('a')).toBeNull();
    expect(screen.getByText('notes/a.md').closest('a')).toBeNull();
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['https://example.org/m']);
  });

  it('Agenda names each item\'s topic in its colour: a sub-topic as a shade of its main topic\'s', async () => {
    const v = view(['finance/investissement/per.md', 'notes/b.md']);
    v.items[0]!.domain = ['finance/investissement'];
    v.topics = { 'finance/investissement': { slug: 'finance/investissement', label: 'Investissement', icon: 'trendingUp', color: 'amber' } };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(v)));
    render(<AgendaScreen />);
    const label = await screen.findByText('Investissement');
    expect(label.getAttribute('style')).toMatch(/color-mix\(in srgb, var\(--c-topic-amber\) \d+%, var\(--c-fg\)\)/);
    expect(screen.getByTitle('Investissement')).toBeTruthy(); // the icon chip
  });

  it('Agenda splits tomorrow from the days after, and the week strip counts each day', async () => {
    const v = view(['a.md', 'b.md', 'c.md']);
    v.items = v.items.map((it, i) => ({ ...it, kind: 'task', daysUntil: i + 1, date: addDays(v.today, i + 1) }));
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(v)));
    render(<AgendaScreen />);
    expect(await screen.findByText('Demain')).toBeTruthy();
    expect(screen.getByText('Journée libre.')).toBeTruthy(); // nothing today
    expect(screen.getByRole('region', { name: 'lundi 15 juin' }).textContent).toContain('dans 2 jours');
    expect(screen.getByLabelText('samedi 13 : 0 élément').hasAttribute('disabled')).toBe(true);
    expect(screen.getByLabelText('dimanche 14 : 1 élément').getAttribute('aria-current')).toBeNull();
    expect(screen.queryByLabelText(/en retard/)).toBeNull();
  });
});
