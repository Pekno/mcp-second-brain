import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react';

// Tiny History-API router: the app lives under /ui/, the brain serves index.html for every route.
const BASE = '/ui';
const listeners = new Set<() => void>();

/** Route path without the /ui prefix: '/', '/agenda', … */
export function currentRoute(): string {
  const p = window.location.pathname;
  const rest = p === BASE || p.startsWith(`${BASE}/`) ? p.slice(BASE.length) : p;
  return rest.replace(/\/+$/, '') || '/';
}

export function navigate(route: string): void {
  const href = BASE + (route === '/' ? '/' : route);
  if (window.location.pathname === href) return;
  window.history.pushState(null, '', href);
  listeners.forEach((l) => l());
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  window.addEventListener('popstate', l);
  return () => {
    listeners.delete(l);
    window.removeEventListener('popstate', l);
  };
}

export function useRoute(): string {
  return useSyncExternalStore(subscribe, currentRoute);
}

export function Link({ to, onClick, ...rest }: { to: string } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const click = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return <a {...rest} href={BASE + (to === '/' ? '/' : to)} onClick={click} />;
}
