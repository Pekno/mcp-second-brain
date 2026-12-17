import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

window.__reduceMotion = false; // before the first render: motion reads the preference once

describe('splash', () => {
  it('plays once per browser session', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ unscoped: true, runner: false, scope: null })));
    const { App } = await import('./App');
    const first = render(<App />);
    expect(screen.getByTestId('splash')).toBeTruthy();
    first.unmount();
    const second = render(<App />);
    expect(screen.queryByTestId('splash')).toBeNull();
    // The reveal circle must not stay on the page: it is sized to the viewport, so it would cut a long page off.
    expect(second.container.querySelector('.app-bg')!.getAttribute('style') ?? '').not.toContain('circle');
  });
});
