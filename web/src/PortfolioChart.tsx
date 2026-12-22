import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { t } from './i18n';
import { RANGES, clipSeries, eur, niceTicks, periodChange, rangeStart, shortDate, shortEur, signedEur, totalSeries, type PfSeries, type Range } from './portfolio-kit';

// Theme tokens only (light and dark follow the theme); identity is also in the legend, never colour alone.
const COLORS = ['--color-accent', '--color-accent-2', '--color-warn', '--color-ok', '--color-cat-web-design', '--color-cat-home'].map((v) => `var(${v})`);
const W = 720;
const H = 210;
const L = 64;
const R = 18;
const T = 16;
const B = 30;
const day = (d: string) => shortDate(d, true);
const chip = (on: boolean) => `btn rounded-full border px-3 py-0.5 text-xs ${on ? 'border-accent bg-accent text-accent-fg' : 'border-border text-muted hover:text-fg'}`;
const tone = (n: number) => (n >= 0 ? 'text-ok' : 'text-danger');

/** Default: total value (solid) against net invested (dashed), the gap tinted. "Par compte": one line per account. */
export function ValueChart({ series: all, order = [] }: { series: PfSeries[]; order?: string[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const [range, setRange] = useState<Range>('Max');
  const [byAccount, setByAccount] = useState(false);
  const reduce = useReducedMotion();
  const first = useRef(true); // the first draw is slow, redraws after a range or mode change are quick
  useEffect(() => {
    first.current = false;
  }, []);
  const dur = reduce ? 0 : first.current ? 1.1 : 0.5;
  const real = all.filter((s) => s.points.length > 0);
  const total = totalSeries(real);
  if (total.points.length < 2) {
    return <p className="p-6 text-center text-sm text-muted">{t('Pas encore assez d’historique : le graphique apparaît dès que des cours ont été relevés sur deux jours différents.', 'Not enough history yet: the chart appears once prices have been recorded on two different days.')}</p>;
  }
  const from = rangeStart(range, total.points[total.points.length - 1]!.date);
  const clipped = clipSeries(total, from);
  const series = byAccount ? real.map((s) => clipSeries(s, from)).filter((s) => s.points.length > 0) : [clipped];
  // Colour follows the account's place in the full list, so it does not shift when a series is empty.
  const color = (id: string) => (byAccount ? COLORS[Math.max(0, order.indexOf(id)) % COLORS.length]! : 'var(--color-accent)');
  const dates = [...new Set(series.flatMap((s) => s.points.map((p) => p.date)))].sort();
  const change = periodChange(clipped);
  const controls = (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <div role="group" aria-label={t('Période', 'Period')} className="flex gap-1.5">
        {RANGES.map((r) => (
          <button key={r} type="button" aria-pressed={range === r} className={chip(range === r)} onClick={() => { setRange(r); setHover(null); }}>{r === '1A' ? t('1A', '1Y') : r}</button>
        ))}
      </div>
      <button type="button" aria-pressed={byAccount} className={chip(byAccount)} onClick={() => { setByAccount((b) => !b); setHover(null); }}>{t('Par compte', 'By account')}</button>
    </div>
  );
  if (dates.length < 2) {
    return <div>{controls}<p className="p-6 text-center text-sm text-muted">{t('Pas assez de relevés sur cette période.', 'Not enough readings in this period.')}</p></div>;
  }
  const values = series.flatMap((s) => [...s.points, ...s.invested]).map((p) => p.total);
  const vMin = Math.min(...values);
  const vMax = Math.max(...values);
  const pad = (vMax - vMin) * 0.1 || Math.max(1, vMax * 0.02);
  const lo = vMin - pad;
  const hi = vMax + pad;
  const x = (i: number) => L + (i * (W - L - R)) / (dates.length - 1);
  const at = new Map(dates.map((d, i) => [d, i]));
  const y = (v: number) => T + ((hi - v) * (H - T - B)) / (hi - lo);
  const pts = (p: PfSeries['points']) => p.map((q) => `${x(at.get(q.date) ?? 0).toFixed(1)},${y(q.total).toFixed(1)}`);
  const path = (p: PfSeries['points']) => pts(p).join(' ');
  const step = (W - L - R) / (dates.length - 1);
  const h = hover === null ? null : Math.min(hover, dates.length - 1); // the date list may have shrunk since
  const date = h === null ? null : dates[h]!;
  const label = byAccount
    ? t(`Valeur dans le temps, une ligne par compte (${series.map((s) => s.label).join(', ')}), du ${day(dates[0]!)} au ${day(dates[dates.length - 1]!)}`, `Value over time, one line per account (${series.map((s) => s.label).join(', ')}), from ${day(dates[0]!)} to ${day(dates[dates.length - 1]!)}`)
    : t(`Valeur totale et versé net dans le temps, du ${day(dates[0]!)} au ${day(dates[dates.length - 1]!)}`, `Total value and net contributions over time, from ${day(dates[0]!)} to ${day(dates[dates.length - 1]!)}`);
  const move = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setHover((h) => Math.max(0, Math.min(dates.length - 1, (h ?? dates.length - 1) + (e.key === 'ArrowRight' ? 1 : -1))));
  };
  return (
    <div>
      {controls}
      <figure className="relative overflow-x-auto">
        {date !== null && h !== null && (
          <div
            role="tooltip"
            className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 space-y-0.5 transition-[left,opacity] duration-150 ease-out starting:opacity-0 motion-reduce:transition-none rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs whitespace-nowrap shadow-lg"
            style={{ left: `${Math.min(80, Math.max(20, (x(h) / W) * 100))}%` }}
          >
            <div className="text-muted">{day(date)}</div>
            {[...series].sort((a, b) => (b.points.find((p) => p.date === date)?.total ?? -Infinity) - (a.points.find((p) => p.date === date)?.total ?? -Infinity)).map((s) => {
              const v = s.points.find((p) => p.date === date)?.total;
              if (v === undefined) return null;
              const inv = s.invested.find((p) => p.date === date)?.total;
              return byAccount ? (
                <div key={s.id}>
                  <span aria-hidden className="mr-1.5 inline-block h-0.5 w-3 align-middle" style={{ background: color(s.id) }} />
                  {s.label} <span className="font-medium">{eur(v)}</span>
                  {inv !== undefined && <span className={tone(v - inv)}> {signedEur(v - inv)}</span>}
                </div>
              ) : (
                <div key={s.id} className="space-y-0.5">
                  <div>{t('Valeur', 'Value')} <span className="font-medium">{eur(v)}</span></div>
                  {inv !== undefined && <div>{t('Versé net', 'Net contributions')} <span className="font-medium">{eur(inv)}</span></div>}
                  {inv !== undefined && <div>{t('Gain', 'Gain')} <span className={`font-medium ${tone(v - inv)}`}>{signedEur(v - inv)}</span></div>}
                </div>
              );
            })}
          </div>
        )}
        <svg
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={label}
          tabIndex={0}
          className="block w-full min-w-[520px] cursor-crosshair outline-none focus-visible:ring-2 focus-visible:ring-accent"
          onPointerLeave={() => setHover(null)}
          onBlur={() => setHover(null)}
          onFocus={() => setHover((h) => h ?? dates.length - 1)}
          onKeyDown={move}
        >
          {niceTicks(lo, hi).map((v) => (
            <g key={v}>
              <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className="stroke-border" strokeDasharray="3 4" />
              <text x={L - 8} y={y(v) + 3.5} textAnchor="end" className="fill-muted text-[10px]">{shortEur(v)}</text>
            </g>
          ))}
          {!byAccount && (
            <motion.polygon key={`gap-${range}`} points={[...pts(clipped.points), ...pts(clipped.invested).reverse()].join(' ')} style={{ fill: 'var(--color-accent)' }}
              initial={reduce ? false : { opacity: 0 }} animate={{ opacity: 0.12 }} transition={{ duration: reduce ? 0 : 0.6, delay: dur * 0.85, ease: 'easeOut' }} />
          )}
          {series.map((s) => {
            const c = color(s.id);
            const last = s.points[s.points.length - 1]!;
            return (
              <g key={`${s.id}-${range}-${byAccount}`}>
                {s.invested.length > 0 && (
                  <motion.polyline points={path(s.invested)} fill="none" strokeWidth={1.5} strokeDasharray="4 4" style={{ stroke: byAccount ? c : 'var(--color-muted)' }}
                    initial={reduce ? false : { opacity: 0 }} animate={{ opacity: byAccount ? 0.5 : 0.9 }} transition={{ duration: reduce ? 0 : 0.5, delay: dur * 0.85, ease: 'easeOut' }} />
                )}
                <motion.polyline points={path(s.points)} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" style={{ stroke: c }}
                  initial={reduce ? false : { pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: dur, ease: 'easeOut' }} />
                <circle cx={x(at.get(last.date) ?? 0)} cy={y(last.total)} r={3.5} aria-hidden className="origin-center animate-ping opacity-50 [animation-duration:2.6s] [transform-box:fill-box] motion-reduce:hidden" style={{ fill: c }} />
                <circle cx={x(at.get(last.date) ?? 0)} cy={y(last.total)} r={3.5} className="stroke-surface" strokeWidth={2} style={{ fill: c }} />
              </g>
            );
          })}
          {h !== null && (
            <>
              <line x1={0} x2={0} y1={T} y2={H - B} className="stroke-muted transition-transform duration-150 ease-out motion-reduce:transition-none" strokeDasharray="2 3" style={{ transform: `translateX(${x(h)}px)` }} />
              {series.map((s) => {
                const v = s.points.find((p) => p.date === date)?.total;
                return v === undefined ? null : (
                  <circle key={s.id} r={4} className="stroke-surface transition-transform duration-150 ease-out motion-reduce:transition-none" strokeWidth={2} style={{ fill: color(s.id), transform: `translate(${x(h)}px, ${y(v)}px)` }} />
                );
              })}
            </>
          )}
          <text x={L} y={H - 8} className="fill-muted text-[10px]">{day(dates[0]!)}</text>
          <text x={W - R} y={H - 8} textAnchor="end" className="fill-muted text-[10px]">{day(dates[dates.length - 1]!)}</text>
          {dates.map((d, i) => (
            <rect key={d} data-date={d} x={x(i) - step / 2} y={0} width={step} height={H - B} fill="transparent" onPointerEnter={() => setHover(i)} />
          ))}
        </svg>
        <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-2 text-xs text-muted">
          <span>
            <svg width="16" height="8" className="mr-1 inline" aria-hidden><line x1="0" y1="4" x2="16" y2="4" className="stroke-muted" strokeWidth={2} /></svg>{byAccount ? t('valeur', 'value') : t('valeur totale', 'total value')}
            <svg width="16" height="8" className="mr-1 ml-3 inline" aria-hidden><line x1="0" y1="4" x2="16" y2="4" className="stroke-muted" strokeWidth={1.5} strokeDasharray="4 4" /></svg>{t('versé net', 'net contributions')}
            {!byAccount && <><span aria-hidden className="mr-1 ml-3 inline-block h-2 w-3 rounded-sm bg-accent/20 align-middle" />{t('écart = gain', 'gap = gain')}</>}
          </span>
          {byAccount && series.map((s) => (
            <span key={s.id} className="inline-flex items-center gap-1.5 text-fg">
              <span aria-hidden className="h-2 w-2 rounded-full" style={{ background: color(s.id) }} />
              {s.label} <span className="text-muted">{eur(s.points[s.points.length - 1]!.total)}</span>
            </span>
          ))}
        </figcaption>
      </figure>
      {change && (
        <p className="mt-2 text-sm text-muted" data-testid="period-change">
          {t('Du', 'From')} {shortDate(change.from)} {t('au', 'to')} {shortDate(change.to)} : {t('valeur', 'value')} <span className="font-medium text-fg">{signedEur(change.dValue)}</span>
          , {t('dont versements', 'of which contributions')} <span className="font-medium text-fg">{signedEur(change.dDeposits)}</span>
          , {t('soit un gain de', 'for a gain of')} <span className={`font-medium ${tone(change.dGain)}`}>{signedEur(change.dGain)}</span>.
        </p>
      )}
    </div>
  );
}
