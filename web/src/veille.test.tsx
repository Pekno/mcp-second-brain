import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { renderInline } from './inline-md';
import { VeilleScreen } from './screens/Veille';
import type { VeilleCard } from './api';

const card = (o: Partial<VeilleCard> = {}): VeilleCard => ({
  path: 'Bookmarks/Instagram/2026-12-01_a.md', title: 'Titre A', description: 'Une ligne', ideas: ['faire **ça**'], worthKnowing: [],
  tags: ['dev'], category: 'dev-tools', categorySource: 'frontmatter', author: 'bob', saved: '2026-12-01',
  source: 'https://www.instagram.com/reel/a/', code: 'a', captionOnly: false,
  media: { video: 'Bookmarks/Instagram/media/a.mp4', still: 'Bookmarks/Instagram/media/a.jpg' }, ...o,
});

function stub(cards: VeilleCard[], topics?: Record<string, unknown>) {
  vi.stubGlobal('fetch', async (url: string) =>
    new Response(JSON.stringify(url.includes('/counts') ? { total: cards.length, categories: { 'dev-tools': cards.length }, topics } : { cards, nextCursor: null })),
  );
}

describe('inline renderer', () => {
  it('renders bold, italic, code and http links', () => {
    const { container } = render(<p>{renderInline('a **b** *c* `d` [e](https://x.org)')}</p>);
    expect(container.querySelector('strong')?.textContent).toBe('b');
    expect(container.querySelector('em')?.textContent).toBe('c');
    expect(container.querySelector('code')?.textContent).toBe('d');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://x.org/');
  });

  it('never produces HTML or a javascript: link', () => {
    const { container } = render(<p>{renderInline('<script>alert(1)</script> [x](javascript:alert(1)) <b>y</b>')}</p>);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('<script>alert(1)</script>');
  });
});

describe('veille screen', () => {
  it('colours a category like the topic it is about, dev-ish ones as shades of it; slate without one', async () => {
    stub([card({ media: null })], { 'dev-tools': { slug: 'projects', label: 'Projets', icon: 'folderGit', color: 'cyan' } });
    const { unmount } = render(<VeilleScreen />);
    await waitFor(() => expect(screen.getByTestId('fallback-band').getAttribute('style')).toContain('--c-topic-cyan'));
    expect(screen.getByTestId('fallback-band').getAttribute('style')).toContain('color-mix(in srgb, var(--c-topic-cyan) 86%, var(--c-fg))');
    unmount();
    stub([card({ media: null })]);
    render(<VeilleScreen />);
    await waitFor(() => expect(screen.getByText('Titre A')).toBeTruthy());
    expect(screen.getByTestId('fallback-band').getAttribute('style')).toContain('--c-cat-other');
  });

  it('shows a fallback band without a still and a caption badge', async () => {
    stub([card({ media: null, captionOnly: true })]);
    render(<VeilleScreen />);
    await waitFor(() => expect(screen.getByText('Titre A')).toBeTruthy());
    expect(screen.getByTestId('fallback-band')).toBeTruthy();
    expect(screen.getByText('résumé tiré de la légende')).toBeTruthy();
  });

  it('renders **bold** in the card description as <strong>, without asterisks', async () => {
    stub([card({ description: 'Gagner du **temps** ici' })]);
    const { container } = render(<VeilleScreen />);
    await waitFor(() => screen.getByText('Titre A'));
    const tile = screen.getByRole('button', { name: 'Titre A' });
    expect(tile.querySelector('strong')?.textContent).toBe('temps');
    expect(tile.textContent).not.toContain('*');
    expect(container).toBeTruthy();
  });

  it('keeps paging when a filtered page is empty but has a next cursor', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      if (url.includes('/counts')) return new Response(JSON.stringify({ total: 1, categories: { 'dev-tools': 1 } }));
      const page = url.includes('cursor=c1') ? { cards: [card()], nextCursor: null } : { cards: [], nextCursor: 'c1' };
      return new Response(JSON.stringify(page));
    });
    render(<VeilleScreen />);
    await waitFor(() => expect(screen.getByText('Titre A')).toBeTruthy());
    expect(urls.filter((u) => u.includes('/ui/api/veille?'))).toHaveLength(2);
  });

  it('requests the video only when the detail opens, and never links a javascript: source', async () => {
    stub([card({ source: 'javascript:alert(1)', ideas: ['lien [x](javascript:alert(1)) et <script>y</script>'] })]);
    const { container } = render(<VeilleScreen />);
    await waitFor(() => screen.getByText('Titre A'));
    expect(container.querySelector('video')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/ui/media/Bookmarks/Instagram/media/a.jpg');
    fireEvent.click(screen.getByRole('button', { name: 'Titre A' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('video')?.getAttribute('src')).toBe('/ui/media/Bookmarks/Instagram/media/a.mp4');
    expect(dialog.querySelector('a')).toBeNull();
    expect(dialog.querySelector('script')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('remembers what was read across mounts', async () => {
    stub([card()]);
    const first = render(<VeilleScreen />);
    await waitFor(() => screen.getByText('Titre A'));
    expect(screen.queryByText('vu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Titre A' }));
    expect(JSON.parse(localStorage.getItem('veille-seen')!)).toEqual(['Bookmarks/Instagram/2026-12-01_a.md']);
    first.unmount();
    render(<VeilleScreen />);
    await waitFor(() => expect(screen.getByText('vu')).toBeTruthy());
  });
  it('trashes behind a confirmation, drops the card and the count; hides the action when not allowed', async () => {
    const posts: { url: string; body: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts.push({ url, body: String(init.body), headers: init.headers as Record<string, string> });
        return new Response(JSON.stringify({ from: 'a', to: 'b' }));
      }
      return new Response(JSON.stringify(url.includes('/counts') ? { total: 1, categories: { 'dev-tools': 1 } } : { cards: [card()], nextCursor: null }));
    });
    const hidden = render(<VeilleScreen />);
    await waitFor(() => screen.getByText('Titre A'));
    fireEvent.click(screen.getByRole('button', { name: 'Titre A' }));
    await screen.findByRole('dialog');
    expect(screen.queryByText('Mettre à la corbeille')).toBeNull();
    expect(screen.queryByText('Corbeille')).toBeNull();
    hidden.unmount();

    render(<VeilleScreen canTrash />);
    await waitFor(() => screen.getByText('Titre A'));
    await waitFor(() => screen.getByText('Tout · 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Titre A' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mettre à la corbeille' }));
    expect(posts).toEqual([]); // nothing before the confirmation
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Mettre ce reel à la corbeille ?' })).getByRole('button', { name: 'Mettre à la corbeille' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ url: '/ui/api/veille/trash', body: JSON.stringify({ path: 'Bookmarks/Instagram/2026-12-01_a.md', confirm: true }) });
    expect(posts[0]!.headers['X-SB-Action']).toBe('1');
    await waitFor(() => expect(screen.queryByText('Titre A')).toBeNull());
    expect(screen.getByText('Tout · 0')).toBeTruthy();
  });

  it('lists the trash and restores, showing an error on refusal', async () => {
    let fail = true;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return fail ? new Response(JSON.stringify({ error: 'target_exists' }), { status: 400 }) : new Response('{}');
      if (url.includes('/veille/trash')) return new Response(JSON.stringify({ cards: [card({ title: 'Jeté' })], nextCursor: null }));
      return new Response(JSON.stringify(url.includes('/counts') ? { total: 0, categories: {} } : { cards: [], nextCursor: null }));
    });
    render(<VeilleScreen canTrash />);
    fireEvent.click(await screen.findByRole('button', { name: 'Corbeille' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Jeté' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Restaurer' }));
    expect((await screen.findByRole('alert')).textContent).toBe('target_exists');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Restaurer' }));
    await waitFor(() => expect(screen.queryByText('Jeté')).toBeNull());
  });

  it('Escape closes only the confirmation, not the detail', async () => {
    stub([card()]);
    render(<VeilleScreen canTrash />);
    await waitFor(() => screen.getByText('Titre A'));
    fireEvent.click(screen.getByRole('button', { name: 'Titre A' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mettre à la corbeille' }));
    await screen.findByRole('dialog', { name: 'Mettre ce reel à la corbeille ?' });
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Mettre ce reel à la corbeille ?' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Titre A' })).toBeTruthy();
  });

  it('uses icons instead of characters, and a loaded still drops its skeleton', async () => {
    stub([card()]);
    const { container } = render(<VeilleScreen canTrash />);
    await waitFor(() => screen.getByText('Titre A'));
    const corbeille = screen.getByRole('button', { name: 'Corbeille' });
    expect(corbeille.querySelector('svg')).toBeTruthy();
    const img = container.querySelector('img')!;
    expect(img.parentElement!.className).toContain('skeleton');
    expect(img.className).toContain('opacity-0');
    fireEvent.load(img);
    expect(img.parentElement!.className).not.toContain('skeleton');
    expect(img.className).toContain('opacity-100');
    fireEvent.click(screen.getByRole('button', { name: 'Titre A' }));
    const close = await screen.findByRole('button', { name: 'Fermer' });
    expect(close.querySelector('svg')).toBeTruthy();
    expect(close.textContent).not.toContain('×');
    expect(screen.getByRole('button', { name: 'Mettre à la corbeille' }).querySelector('svg')).toBeTruthy();
  });

  it('shows an icon on Restaurer in the trash view', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/veille/trash')) return new Response(JSON.stringify({ cards: [card({ title: 'Jeté' })], nextCursor: null }));
      return new Response(JSON.stringify(url.includes('/counts') ? { total: 0, categories: {} } : { cards: [], nextCursor: null }));
    });
    render(<VeilleScreen canTrash />);
    fireEvent.click(await screen.findByRole('button', { name: 'Corbeille' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Jeté' }));
    expect((await screen.findByRole('button', { name: 'Restaurer' })).querySelector('svg')).toBeTruthy();
  });
});
