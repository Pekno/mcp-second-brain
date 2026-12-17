import { useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';
const KEY = 'sb-theme';
const DARK = '(prefers-color-scheme: dark)';

/** The explicit choice, or null = follow the system. Storage may be blocked: then it is just null. */
export function storedTheme(): Theme | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : null;
  } catch {
    return null;
  }
}

export const systemTheme = (): Theme => (window.matchMedia?.(DARK).matches ? 'dark' : 'light');
export const effectiveTheme = (): Theme => storedTheme() ?? systemTheme();

/** Set before first render (main.tsx); no inline script, the CSP forbids it. */
export function initTheme(): void {
  const t = storedTheme();
  if (t) document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}

export function setTheme(t: Theme): void {
  document.documentElement.dataset.theme = t;
  try {
    localStorage.setItem(KEY, t);
  } catch {
    /* the choice just won't persist */
  }
}

/** Effective theme, kept in step with the toggle and with the system preference. */
export function useTheme(): [Theme, () => void] {
  const [theme, set] = useState<Theme>(effectiveTheme);
  useEffect(() => {
    const mq = window.matchMedia?.(DARK);
    const sync = () => set(effectiveTheme());
    mq?.addEventListener('change', sync);
    return () => mq?.removeEventListener('change', sync);
  }, []);
  return [
    theme,
    () => {
      const next: Theme = theme === 'dark' ? 'light' : 'dark';
      setTheme(next);
      set(next);
    },
  ];
}
