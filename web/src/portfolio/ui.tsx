import type { ReactNode } from 'react';
import { motion, useReducedMotion, type Variants } from 'motion/react';
import { Icon } from '../icons';
import { t } from '../i18n';
import { Card } from '../motion-kit';
import { pct, signedEur } from '../portfolio-kit';

export const ghostBtn = 'btn rounded-full border border-border px-4 py-1.5 text-sm hover:border-accent hover:text-accent';

export const EditButton = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <button type="button" aria-label={label} onClick={onClick} className="btn inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-xs hover:border-accent hover:text-accent">
    <Icon name="pencil" size={12} />{t('Modifier', 'Edit')}
  </button>
);

/** Classes of a `<details>` that animates and shows a rotating chevron in its `Summary`. */
export const DETAILS = 'group disclosure';
export const Summary = ({ children, className = '' }: { children: ReactNode; className?: string }) => (
  <summary className={`flex list-none items-center gap-1.5 text-muted transition-colors hover:text-fg [&::-webkit-details-marker]:hidden ${className}`}>
    <Icon name="chevronRight" size={14} className="transition-transform duration-200 ease-out group-open:rotate-90 motion-reduce:transition-none" />
    {children}
  </summary>
);

export const Badge = ({ children, tone = 'text-muted' }: { children: ReactNode; tone?: string }) => (
  <span className={`rounded-full border border-border px-1.5 py-px text-[10px] tracking-wide whitespace-nowrap ${tone}`}>{children}</span>
);

/** Latent gain: sign and (when known) percent are always written, colour only reinforces. */
export function Pnl({ pnl, pct: p }: { pnl: number | null; pct: number | null }) {
  if (pnl === null) return <span className="text-muted">—</span>;
  return (
    <span className={pnl >= 0 ? 'text-ok' : 'text-danger'}>
      <Icon name={pnl >= 0 ? 'arrowUpRight' : 'arrowDownRight'} size={12} className="mr-0.5" />
      {signedEur(pnl)}
      {p !== null && <span className="text-muted"> ({pct(p)})</span>}
    </span>
  );
}

export const Section = ({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) => (
  <Card className="p-6">
    <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
      <h2 className="text-lg">{title}</h2>
      {meta && <span className="text-sm text-muted">{meta}</span>}
    </div>
    {children}
  </Card>
);

export const Empty = ({ children }: { children: ReactNode }) => <p className="py-6 text-center text-sm text-muted">{children}</p>;

/** Thin share bar; `mark` (0..100) draws a reference tick. The fill animates from 0 to its own value, on mount and on every change. */
export function Bar({ value, mark }: { value: number; mark?: number }) {
  const reduce = useReducedMotion();
  const v = Math.min(100, Math.max(0, value)) / 100;
  return (
    <div className="relative h-1.5 rounded-full bg-fg/10" aria-hidden>
      <motion.div
        data-bar={v}
        className="h-full origin-left rounded-full bg-accent-2"
        initial={reduce ? false : { scaleX: 0 }}
        animate={{ scaleX: v }}
        transition={{ duration: reduce ? 0 : 0.7, ease: 'easeOut' }}
      />
      {mark !== undefined && <div className="absolute -top-0.5 h-2.5 w-0.5 rounded bg-fg" style={{ left: `${Math.min(100, mark)}%` }} />}
    </div>
  );
}

/** Decorative trend line of the last points (the figures next to it carry the meaning); draws itself in. */
export function Spark({ values }: { values: number[] }) {
  const reduce = useReducedMotion();
  if (values.length < 2) return null;
  const lo = Math.min(...values);
  const span = Math.max(...values) - lo || 1;
  const d = values.map((v, i) => `${((i / (values.length - 1)) * 100).toFixed(1)},${(22 - ((v - lo) / span) * 20).toFixed(1)}`).join(' ');
  const draw: Variants = { hidden: { pathLength: 0 }, show: { pathLength: 1, transition: { duration: reduce ? 0 : 0.9, ease: 'easeOut' } } };
  return (
    <svg viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden className="h-6 w-full">
      <motion.polyline points={d} fill="none" strokeWidth={1.5} vectorEffect="non-scaling-stroke" strokeLinejoin="round" className="stroke-accent" variants={draw} />
    </svg>
  );
}
