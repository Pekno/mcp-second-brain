import { motion, useReducedMotion } from 'motion/react';
import type { ReactNode } from 'react';
import { Link } from './router';
import { Logo } from './Logo';
import { useTheme } from './theme';
import { action } from './api';
import { t } from './i18n';

const icon = (d: string) => (
  <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);
const ICONS = {
  veille: icon('M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z'),
  agenda: icon('M4 6h16v14H4ZM4 10h16M8 3v4M16 3v4'),
  graph: (
    <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden>
      <path d="M7.4 7.6l3.6 8.2M16.6 9.4l-3.8 6.4M8 6.6l8 1.4" />
      <circle cx="6" cy="6" r="2.2" />
      <circle cx="18" cy="8.5" r="2.2" />
      <circle cx="12" cy="18" r="2.2" />
    </svg>
  ),
  status: icon('M3 12h4l3-8 4 16 3-8h4'),
  jobs: icon('M5 4h14v4H5ZM5 10h14v4H5ZM5 16h14v4H5Z'),
  portfolio: icon('M3 7h18v13H3ZM8 7V4h8v3M3 13h18'),
};

interface Item {
  id: string;
  label: string;
  icon: ReactNode;
  to?: string;
  href?: string;
}

export function railItems(runner: boolean, status = false): Item[] {
  const items: Item[] = [
    { id: 'veille', label: t('Veille', 'Feed'), icon: ICONS.veille, to: '/' },
    { id: 'agenda', label: 'Agenda', icon: ICONS.agenda, to: '/agenda' },
    { id: 'graph', label: 'Graph', icon: ICONS.graph, to: '/graph' },
  ];
  if (status) items.push({ id: 'status', label: t('Statut', 'Status'), icon: ICONS.status, to: '/status' });
  if (runner) {
    items.push({ id: 'jobs', label: 'Jobs', icon: ICONS.jobs, to: '/jobs' });
    items.push({ id: 'portfolio', label: 'Portfolio', icon: ICONS.portfolio, to: '/portfolio' });
  }
  return items;
}

function ThemeToggle() {
  const [theme, toggle] = useTheme();
  const dark = theme === 'dark';
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={dark ? t('Passer au thème clair', 'Switch to light theme') : t('Passer au thème sombre', 'Switch to dark theme')}
      className="mt-2 grid h-11 w-11 place-items-center rounded-full text-muted transition-colors hover:text-fg"
    >
      <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {dark ? (
          <path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        ) : (
          <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
        )}
      </svg>
    </button>
  );
}

/** Ends the session on the server (its tokens with it), then shows the public signed-out page. */
function SignOut() {
  return (
    <button
      type="button"
      onClick={() => void action('/ui/logout').then(() => window.location.replace('/ui/signed-out'), () => undefined)}
      aria-label={t('Se déconnecter', 'Sign out')}
      className="grid h-11 w-11 place-items-center rounded-full text-muted transition-colors hover:text-fg"
    >
      {icon('M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9')}
    </button>
  );
}

export function Rail({ route, runner, status = false }: { route: string; runner: boolean; status?: boolean }) {
  const reduce = useReducedMotion();
  const items = railItems(runner, status);
  return (
    <motion.nav
      aria-label={t('Navigation', 'Navigation')}
      className="fixed top-4 left-4 z-20 flex w-16 flex-col items-center gap-2 rounded-full border border-border bg-surface px-2 py-4 text-muted shadow-card"
    >
      <Logo size={LOGO_SIZE} className="mb-3 text-accent" />
      {items.map((it, i) => {
        const active = it.to === route;
        const cls =
          'group relative grid h-11 w-11 place-items-center rounded-full transition-colors hover:text-fg ' +
          (active ? 'text-accent-fg hover:text-accent-fg' : 'text-muted');
        const inner = (
          <>
            {active && (
              <motion.span
                layoutId="rail-active"
                className="absolute inset-0 rounded-full bg-accent"
                transition={reduce ? { duration: 0 } : { type: 'spring', stiffness: 500, damping: 38 }}
              />
            )}
            <span className="relative">{it.icon}</span>
            <span className="pointer-events-none absolute left-full ml-3 rounded-lg border border-border bg-surface-2 px-2.5 py-1 text-xs whitespace-nowrap text-fg opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100">
              {it.label}
            </span>
          </>
        );
        return (
          <motion.div
            key={it.id}
            // Top-down entrance: own delay per item (a parent stagger stalls when items are added later).
            initial={{ opacity: 0, y: reduce ? 0 : -8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: reduce ? 0 : i * 0.08, duration: reduce ? 0.2 : 0.3 }}
          >
            {it.to ? (
              <Link to={it.to} className={cls} aria-label={it.label} aria-current={active ? 'page' : undefined}>
                {inner}
              </Link>
            ) : (
              <a href={it.href} className={cls} aria-label={it.label}>
                {inner}
              </a>
            )}
          </motion.div>
        );
      })}
      <ThemeToggle />
      <SignOut />
    </motion.nav>
  );
}

const LOGO_SIZE = 32;
