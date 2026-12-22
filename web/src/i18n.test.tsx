import { afterEach, describe, expect, it, vi } from 'vitest';

describe('English UI', () => {
  afterEach(() => {
    document.documentElement.lang = 'fr'; // what the other suites expect (test/setup.ts)
    vi.resetModules();
  });

  it('takes the language the server put on <html lang>', async () => {
    document.documentElement.lang = 'en';
    vi.resetModules();
    const i18n = await import('./i18n');
    const { railItems } = await import('./Rail');
    expect(i18n.t('a', 'b')).toBe('b');
    expect(i18n.LOCALE).toBe('en-GB');
    const labels = railItems(true, true).map((i) => i.label);
    expect(labels).toContain('Feed');
    expect(labels).toContain('Status');
  });
});
