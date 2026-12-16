import { motion, useReducedMotion } from 'motion/react';
import type { ReactNode } from 'react';
import { Link } from './router';
import { Logo } from './Logo';

const icon = (d: string) => (
  <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);
const ICONS = {
  veille: icon('M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z'),
  agenda: icon('M4 6h16v14H4ZM4 10h16M8 3v4M16 3v4'),
  graph: icon('M6 6a2 2 0 1 0 0 .01M18 8a2 2 0 1 0 0 .01M12 18a2 2 0 1 0 0 .01M7.6 7.2l3.2 9M16.6 9.4l-3.4 7.2M8 6.4l8 1.4'),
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

export function railItems(runner: boolean): Item[] {
  const items: Item[] = [
    { id: 'veille', label: 'Veille', icon: ICONS.veille, to: '/' },
    { id: 'agenda', label: 'Agenda', icon: ICONS.agenda, to: '/agenda' },
    { id: 'graph', label: 'Graph', icon: ICONS.graph, to: '/graph' },
  ];
  if (runner) {
    // Plain links: the runner pages stay server-rendered under /ui/runner/ for now.
    items.push({ id: 'jobs', label: 'Jobs', icon: ICONS.jobs, href: '/ui/runner/' });
    items.push({ id: 'portfolio', label: 'Portfolio', icon: ICONS.portfolio, href: '/ui/runner/portfolio' });
  }
  return items;
}

export function Rail({ route, runner }: { route: string; runner: boolean }) {
  const reduce = useReducedMotion();
  const items = railItems(runner);
  return (
    <motion.nav
      aria-label="Navigation"
      className="fixed top-4 left-4 z-20 flex w-16 flex-col items-center gap-2 rounded-full bg-forest-900 px-2 py-4 text-mint-100 shadow-card"
      initial="hidden"
      animate="show"
      variants={{ hidden: {}, show: { transition: { staggerChildren: reduce ? 0 : 0.08 } } }}
    >
      <Logo size={LOGO_SIZE} className="mb-3 text-mint-300" />
      {items.map((it) => {
        const active = it.to === route;
        const cls =
          'group relative grid h-11 w-11 place-items-center rounded-full transition-colors hover:text-white ' +
          (active ? 'text-forest-900' : 'text-mint-100/80');
        const inner = (
          <>
            {active && (
              <motion.span
                layoutId="rail-active"
                className="absolute inset-0 rounded-full bg-mint-300"
                transition={reduce ? { duration: 0 } : { type: 'spring', stiffness: 500, damping: 38 }}
              />
            )}
            <span className="relative">{it.icon}</span>
            <span className="pointer-events-none absolute left-full ml-3 rounded-lg bg-forest-950 px-2.5 py-1 text-xs whitespace-nowrap text-white opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100">
              {it.label}
            </span>
          </>
        );
        return (
          <motion.div
            key={it.id}
            variants={{ hidden: { opacity: 0, y: -8 }, show: { opacity: 1, y: 0, transition: { duration: reduce ? 0.2 : 0.3 } } }}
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
    </motion.nav>
  );
}

const LOGO_SIZE = 32;
