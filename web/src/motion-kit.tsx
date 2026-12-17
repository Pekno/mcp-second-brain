import { useEffect, useRef, useState, type ReactNode } from 'react';
import { animate, motion, useReducedMotion, type Variants } from 'motion/react';

/** Cards arrive one after another, each from blurred/transparent to sharp. Blur only on these entering cards. */
const container: Variants = { hidden: {}, show: { transition: { staggerChildren: 0.08 } } };

export function Stagger({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <motion.div className={className} variants={container} initial="hidden" animate="show">
      {children}
    </motion.div>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  const reduce = useReducedMotion();
  const variants: Variants = reduce
    ? { hidden: { opacity: 0 }, show: { opacity: 1, transition: { duration: 0.2 } } }
    : {
        hidden: { opacity: 0, y: 14, filter: 'blur(10px)' },
        show: { opacity: 1, y: 0, filter: 'blur(0px)', transitionEnd: { filter: 'none' }, transition: { duration: 0.45, ease: 'easeOut' } }, // no filter left: it would trap position:fixed children
      };
  return (
    <motion.section variants={variants} className={`glass-card ${className}`}>
      {children}
    </motion.section>
  );
}

export function Kpi({ label, children, note }: { label: string; children: ReactNode; note?: ReactNode }) {
  return (
    <Card className="p-5">
      <p className="text-sm text-muted">{label}</p>
      <div className="big-number whitespace-nowrap">{children}</div>
      {note && <p className="mt-1 text-xs text-muted">{note}</p>}
    </Card>
  );
}

/** Page title written letter by letter; `accent` is the single serif-italic word. */
export function Title({ text, accent }: { text: string; accent: string }) {
  const reduce = useReducedMotion();
  const letters = (s: string, cls = '') =>
    [...s].map((ch, i) => (
      <motion.span
        key={i}
        aria-hidden
        className={cls}
        style={{ display: 'inline-block', whiteSpace: 'pre' }}
        variants={{ hidden: { opacity: 0 }, show: { opacity: 1, transition: { duration: reduce ? 0.2 : 0.05 } } }}
      >
        {ch}
      </motion.span>
    ));
  return (
    <motion.h1
      aria-label={`${text} ${accent}`}
      className="text-4xl font-light tracking-tight text-fg md:text-5xl"
      initial="hidden"
      animate="show"
      variants={{ hidden: {}, show: { transition: { staggerChildren: reduce ? 0 : 0.03, delayChildren: 0.1 } } }}
    >
      {letters(text + ' ')}
      {letters(accent, 'font-serif italic font-normal text-accent')}
    </motion.h1>
  );
}

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

/** Digits roll from 0 to the value (~0.8 s) the first time it is shown; later value changes snap. */
export function RollingNumber({ value, pad = 2, className = '' }: { value: number; pad?: number; className?: string }) {
  const reduce = useReducedMotion();
  const settled = useRef(false);
  const text = String(Math.max(0, Math.trunc(value))).padStart(pad, '0');
  if (reduce) return <span className={className}>{text}</span>;
  return (
    <span className={className} aria-label={text} role="img" style={{ display: 'inline-flex' }}>
      {[...text].map((ch, i) => (
        <span key={i} aria-hidden style={{ display: 'inline-block', height: '1em', overflow: 'hidden', lineHeight: 1 }}>
          <motion.span
            style={{ display: 'flex', flexDirection: 'column' }}
            initial={{ y: '0em' }}
            animate={{ y: `${-Number(ch)}em` }}
            transition={{ duration: settled.current ? 0 : 0.8, ease: 'easeOut' }}
            onAnimationComplete={() => (settled.current = true)}
          >
            {DIGITS.map((d) => (
              <span key={d} style={{ height: '1em', lineHeight: 1 }}>
                {d}
              </span>
            ))}
          </motion.span>
        </span>
      ))}
    </span>
  );
}

/** Runs 0 → value (~0.9 s) when first shown, then tweens (~0.4 s) when `value` changes. The label is always the final text. */
export function CountUp({ value, format, className = '' }: { value: number; format: (n: number) => string; className?: string }) {
  const reduce = useReducedMotion();
  const [shown, setShown] = useState(0);
  const last = useRef(0);
  const started = useRef(false);
  useEffect(() => {
    if (reduce) return; // runs at mount, not on scroll: a figure never seen must not stay at 0 (print, full-page capture)
    const first = !started.current;
    started.current = true;
    const c = animate(first ? 0 : last.current, value, {
      duration: first ? 0.9 : 0.4,
      ease: 'easeOut',
      onUpdate: (v) => {
        last.current = v;
        setShown(v);
      },
    });
    return () => c.stop();
  }, [value, reduce]);
  if (reduce) return <span className={`tabular-nums ${className}`}>{format(value)}</span>;
  return (
    <span role="img" aria-label={format(value)} className={`tabular-nums ${className}`}>
      <span aria-hidden>{format(shown)}</span>
    </span>
  );
}
