import { useState, type KeyboardEvent } from 'react';
import { eur, signedEur, type PfSeries } from './portfolio-kit';

// Theme tokens only (light and dark follow the theme); identity is also in the legend, never colour alone.
const COLORS = ['--color-accent', '--color-accent-2', '--color-warn', '--color-ok', '--color-cat-web-design', '--color-cat-home'].map((v) => `var(${v})`);
const W = 720;
const H = 210;
const L = 64;
const R = 18;
const T = 16;
const B = 30;
const day = (d: string) => new Date(d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });

/** One line per account (dashed: net invested), a hover/keyboard tooltip listing every line at the date. */
export function ValueChart({ series: all, order = [] }: { series: PfSeries[]; order?: string[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const series = all.filter((s) => s.points.length > 0);
  // Colour follows the account's place in the full list, so it does not shift when a series is empty.
  const color = (id: string) => COLORS[Math.max(0, order.indexOf(id)) % COLORS.length]!;
  const dates = [...new Set(series.flatMap((s) => s.points.map((p) => p.date)))].sort();
  if (dates.length < 2) {
    return <p className="p-6 text-center text-sm text-muted">Pas encore assez d’historique : le graphique apparaît dès que des cours ont été relevés sur deux jours différents.</p>;
  }
  const totals = series.flatMap((s) => [...s.points, ...s.invested]).map((p) => p.total);
  const vMin = Math.min(...totals);
  const vMax = Math.max(...totals);
  const pad = (vMax - vMin) * 0.1 || Math.max(1, vMax * 0.02);
  const lo = vMin - pad;
  const hi = vMax + pad;
  const x = (i: number) => L + (i * (W - L - R)) / (dates.length - 1);
  const at = new Map(dates.map((d, i) => [d, i]));
  const y = (v: number) => T + ((hi - v) * (H - T - B)) / (hi - lo);
  const path = (pts: PfSeries['points']) => pts.map((p) => `${x(at.get(p.date) ?? 0).toFixed(1)},${y(p.total).toFixed(1)}`).join(' ');
  const step = (W - L - R) / (dates.length - 1);
  const date = hover === null ? null : dates[hover]!;
  const nf0 = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 });
  const label = `Valeur dans le temps, une ligne par compte (${series.map((s) => s.label).join(', ')}), du ${day(dates[0]!)} au ${day(dates[dates.length - 1]!)}`;
  const move = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setHover((h) => Math.max(0, Math.min(dates.length - 1, (h ?? dates.length - 1) + (e.key === 'ArrowRight' ? 1 : -1))));
  };
  return (
    <figure className="relative overflow-x-auto">
      {date !== null && hover !== null && (
        <div
          role="tooltip"
          className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 space-y-0.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs whitespace-nowrap shadow-lg"
          style={{ left: `${Math.min(80, Math.max(20, (x(hover) / W) * 100))}%` }}
        >
          <div className="text-muted">{day(date)}</div>
          {series.map((s) => {
            const v = s.points.find((p) => p.date === date)?.total;
            if (v === undefined) return null;
            const inv = s.invested.find((p) => p.date === date)?.total;
            return (
              <div key={s.id}>
                <span aria-hidden className="mr-1.5 inline-block h-0.5 w-3 align-middle" style={{ background: color(s.id) }} />
                {s.label} <span className="font-medium">{eur(v)}</span>
                {inv !== undefined && <span className={v - inv >= 0 ? 'text-ok' : 'text-danger'}> {signedEur(v - inv)}</span>}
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
        className="block w-full min-w-[520px] outline-none focus-visible:ring-2 focus-visible:ring-accent"
        onPointerLeave={() => setHover(null)}
        onBlur={() => setHover(null)}
        onFocus={() => setHover((h) => h ?? dates.length - 1)}
        onKeyDown={move}
      >
        {[vMin, (vMin + vMax) / 2, vMax].map((v, i) => (
          <g key={i}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className="stroke-border" strokeDasharray="3 4" />
            <text x={L - 8} y={y(v) + 3.5} textAnchor="end" className="fill-muted text-[10px]">{nf0.format(v)}</text>
          </g>
        ))}
        {series.map((s) => {
          const c = color(s.id);
          const last = s.points[s.points.length - 1]!;
          return (
            <g key={s.id}>
              {s.invested.length > 0 && <polyline points={path(s.invested)} fill="none" strokeWidth={1.5} strokeDasharray="4 4" opacity={0.5} style={{ stroke: c }} />}
              <polyline points={path(s.points)} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" style={{ stroke: c }} />
              <circle cx={x(at.get(last.date) ?? 0)} cy={y(last.total)} r={3.5} className="stroke-surface" strokeWidth={2} style={{ fill: c }} />
            </g>
          );
        })}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} className="stroke-muted" strokeDasharray="2 3" />}
        <text x={L} y={H - 8} className="fill-muted text-[10px]">{day(dates[0]!)}</text>
        <text x={W - R} y={H - 8} textAnchor="end" className="fill-muted text-[10px]">{day(dates[dates.length - 1]!)}</text>
        {dates.map((d, i) => (
          <rect key={d} data-date={d} x={x(i) - step / 2} y={0} width={step} height={H - B} fill="transparent" onPointerEnter={() => setHover(i)} />
        ))}
      </svg>
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-2 text-xs text-muted">
        <span>
          <svg width="16" height="8" className="mr-1 inline" aria-hidden><line x1="0" y1="4" x2="16" y2="4" className="stroke-muted" strokeWidth={2} /></svg>valeur
          <svg width="16" height="8" className="mr-1 ml-3 inline" aria-hidden><line x1="0" y1="4" x2="16" y2="4" className="stroke-muted" strokeWidth={1.5} strokeDasharray="4 4" /></svg>investi
        </span>
        {series.map((s) => (
          <span key={s.id} className="inline-flex items-center gap-1.5 text-fg">
            <span aria-hidden className="h-2 w-2 rounded-full" style={{ background: color(s.id) }} />
            {s.label} <span className="text-muted">{eur(s.points[s.points.length - 1]!.total)}</span>
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
