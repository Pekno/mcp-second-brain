import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

// jsdom has no matchMedia. Tests run with reduced motion unless a file sets window.__reduceMotion = false
// BEFORE the first render (motion reads the preference once).
declare global {
  interface Window {
    __reduceMotion?: boolean;
  }
}
window.matchMedia = ((query: string) => ({
  matches: query.includes('prefers-reduced-motion') && window.__reduceMotion !== false,
  media: query,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  onchange: null,
  dispatchEvent: () => false,
})) as unknown as typeof window.matchMedia;

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});
