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
    render(<App />);
    expect(screen.queryByTestId('splash')).toBeNull();
  });
});
