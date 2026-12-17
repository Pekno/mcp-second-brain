import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Loading } from './Loading';
import { Rail } from './Rail';
import { VeilleScreen } from './screens/Veille';
import type { VeilleCard } from './api';

const card = (n: string): VeilleCard => ({
  path: `Bookmarks/Instagram/${n}.md`, title: `Titre ${n}`, description: '', ideas: [], worthKnowing: [], tags: [], category: 'ai-agents',
  categorySource: 'frontmatter', author: null, saved: '2026-12-01', source: null, code: n, captionOnly: false, media: null,
}) as unknown as VeilleCard;

describe('theme toggle', () => {
  it('sets data-theme, persists it and flips back', () => {
    render(<Rail route="/" runner={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Passer au thème sombre' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem('sb-theme')).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: 'Passer au thème clair' }));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem('sb-theme')).toBe('light');
    delete document.documentElement.dataset.theme;
  });
});

describe('loading', () => {
  it('is a polite status with a text label', () => {
    render(<Loading />);
    const s = screen.getByRole('status');
    expect(s.getAttribute('aria-live')).toBe('polite');
    expect(s.textContent).toBe('Chargement…');
  });
});

describe('veille screen: chips and infinite scroll', () => {
  it('shows counts inside the category chips and has no aside', async () => {
    vi.stubGlobal('fetch', async (url: string) =>
      new Response(JSON.stringify(url.includes('/counts') ? { total: 200, categories: { 'ai-agents': 83 } } : { cards: [card('a')], nextCursor: null })),
    );
    render(<VeilleScreen />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'IA & agents · 83' })).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Tout · 200' })).toBeTruthy();
    expect(screen.queryByLabelText('Catégories')).toBeNull();
  });

  it('loads the next page when the sentinel intersects, once', async () => {
    let fire: (() => void) | undefined;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: (e: Array<{ isIntersecting: boolean }>) => void) { fire = () => cb([{ isIntersecting: true }]); }
      observe() {}
      disconnect() {}
    });
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      if (url.includes('/counts')) return new Response(JSON.stringify({ total: 2, categories: { 'ai-agents': 2 } }));
      return new Response(JSON.stringify(url.includes('cursor=c1') ? { cards: [card('b')], nextCursor: null } : { cards: [card('a')], nextCursor: 'c1' }));
    });
    render(<VeilleScreen />);
    await waitFor(() => screen.getByText('Titre a'));
    expect(screen.queryByText('Charger la suite')).toBeNull();
    // Page 1 can show while its load is still settling, and a fire then is rightly ignored: keep
    // intersecting until page 2 shows. Repeated fires must still fetch it once (checked below).
    await waitFor(() => {
      act(() => fire?.());
      screen.getByText('Titre b');
    });
    expect(urls.filter((u) => u.includes('cursor=c1'))).toHaveLength(1);
  });
});
