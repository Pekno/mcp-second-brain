import { Fragment, useState } from 'react';
import { Icon } from '../icons';
import { t } from '../i18n';
import { eur, lineStats, qty, quoteState, share, shortDate, type PfAccount, type PfInstrument, type PfPosition } from '../portfolio-kit';
import { Badge, Bar, DETAILS, EditButton, Empty, Pnl, Summary } from './ui';

type Sort = 'value' | 'gain' | 'name';
type GroupBy = 'account' | 'bucket';
interface Row { p: PfPosition; value: number | null; pnl: number | null; pct: number | null }

const nullsLast = (a: number | null, b: number | null) => (b ?? -Infinity) - (a ?? -Infinity);
const SORTS: Record<Sort, (a: Row, b: Row) => number> = {
  value: (a, b) => nullsLast(a.value, b.value),
  gain: (a, b) => nullsLast(a.pct, b.pct),
  name: (a, b) => a.p.name.localeCompare(b.p.name),
};
const th = 'px-2 py-2 text-left text-xs font-medium text-muted';
const num = 'px-2 py-2 text-right tabular-nums';

/** Share of the portfolio, in figures and as a bar; `mark` draws the profile's reference for a group. */
const Weight = ({ value, mark }: { value: number | null; mark?: number }) =>
  value === null ? <span className="text-muted">—</span> : (
    <div className="ml-auto w-20">
      <div className="text-right text-xs tabular-nums">{share(value)}</div>
      <Bar value={value} mark={mark} />
    </div>
  );

function Price({ p, now }: { p: PfPosition; now: string }) {
  const st = quoteState(p.quote, now);
  if (!p.quote) return <Badge tone="text-warn">{t('sans cours', 'no price')}</Badge>;
  return (
    <div className="flex flex-col items-end gap-0.5">
      <span>{eur(p.quote.price)}</span>
      {st === 'stale' ? (
        <Badge tone="text-warn"><Icon name="alert" size={10} className="mr-0.5" />{t('cours du', 'price of')} {shortDate(p.quote.as_of)}</Badge>
      ) : (
        <span className="text-xs text-muted">{shortDate(p.quote.as_of)}</span>
      )}
      {st === 'ledger' && <Badge>{t('dernière opération', 'last transaction')}</Badge>}
    </div>
  );
}

function Line({ r, tag, weight, now, onEdit }: { r: Row; tag: string; weight: number | null; now: string; onEdit: (t: string) => void }) {
  const [open, setOpen] = useState(false);
  const { p } = r;
  return (
    <Fragment>
      <tr className="transition-colors duration-150 hover:bg-surface-2/60">
        <td className="px-2 py-2">
          <div className="flex items-start gap-1.5">
            <button type="button" aria-expanded={open} aria-label={t(`Détails ${p.ticker}`, `Details ${p.ticker}`)} onClick={() => setOpen((o) => !o)} className="btn mt-0.5 rounded px-1 text-muted hover:text-accent">
              <Icon name="chevronRight" size={14} className={`transition-transform duration-200 ease-out motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} />
            </button>
            <div>
              <div className="font-medium">{p.name}</div>
              <div className="text-xs text-muted"><span className="font-mono">{p.ticker}</span>{p.role && ` · ${p.role}`}{tag && <> · <Badge>{tag}</Badge></>}</div>
            </div>
          </div>
        </td>
        <td className="px-2 py-2"><Weight value={weight} /></td>
        <td className={`${num} whitespace-nowrap`}>{r.value !== null ? eur(r.value) : '—'}</td>
        <td className={num}><Pnl pnl={r.pnl} pct={r.pct} /></td>
        <td className={num}><Price p={p} now={now} /></td>
        <td className="px-2 py-2"><EditButton label={t(`Modifier l’instrument ${p.ticker}`, `Edit instrument ${p.ticker}`)} onClick={() => onEdit(p.ticker)} /></td>
      </tr>
      {open && (
        <tr>
          <td colSpan={6} className="px-2 pb-3">
            <dl className="pop-in grid grid-cols-2 gap-2 pl-7 text-xs sm:grid-cols-4">
              {([[t('Quantité', 'Quantity'), p.quantite !== null ? qty(p.quantite) : '—'], [t('PRU', 'Avg. cost'), p.pru !== null ? eur(p.pru) : '—'], [t('Groupe', 'Group'), p.bucket || '—'], [t('Source du cours', 'Price source'), p.quote?.source ?? '—']] as const).map(([k, v]) => (
                <div key={k}><dt className="text-muted">{k}</dt><dd className="tabular-nums">{v}</dd></div>
              ))}
            </dl>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

/**
 * Held lines in sections, largest first: by account (then "Sans compte") or by group. A section header carries its share of the
 * portfolio (by group: against `reference`, the profile's optional target share in %), so the table is also the allocation view.
 * Each row carries the other dimension as a label, so both are always readable. Closed lines are folded away.
 */
export function Positions({ positions, accounts, instruments, now, sort, by, reference, onEdit }: { positions: PfPosition[]; accounts: PfAccount[]; instruments: PfInstrument[]; now: string; sort: Sort; by: GroupBy; reference: Record<string, number>; onEdit: (t: string) => void }) {
  if (positions.length === 0) return <Empty>{t('Aucun instrument. Ajoutez-en un avec « + Instrument », puis enregistrez vos achats d’ouverture.', 'No instruments. Add one with “+ Instrument”, then record your opening purchases.')}</Empty>;
  const rows: Row[] = positions.filter((p) => p.detenu).map((p) => ({ p, ...lineStats(p) }));
  const total = rows.reduce((n, r) => n + (r.value ?? 0), 0); // lines shown, so weights add up to 100 %
  const sum = (rs: Row[]) => rs.reduce((n, r) => n + (r.value ?? 0), 0);
  const accountLabel = new Map(accounts.map((a) => [a.id, a.label]));
  const section = (key: string, label: string, rs: Row[], total = sum(rs), mark?: number) => ({ key, label, total, mark, rows: rs });
  const groups = (by === 'account'
    ? [
        ...[...accounts].sort((a, b) => b.value - a.value).map((a) => section(a.id, a.label, rows.filter((r) => r.p.account === a.id), a.value)),
        section('', t('Sans compte', 'No account'), rows.filter((r) => !accountLabel.has(r.p.account))),
      ]
    : [...new Set(rows.map((r) => r.p.bucket))].map((b) => section(b, b || t('Sans groupe', 'No group'), rows.filter((r) => r.p.bucket === b), undefined, Object.hasOwn(reference, b) ? reference[b] : undefined)).sort((a, b) => b.total - a.total)
  ).filter((g) => g.rows.length > 0);
  const heldTickers = new Set(rows.map((r) => r.p.ticker));
  const closed = instruments.filter((i) => !heldTickers.has(i.ticker) && i.watch !== 1);
  return (
    <>
      {by === 'bucket' && rows.length > 0 && rows.every((r) => !r.p.bucket) && (
        <p className="mb-3 text-sm text-muted">{t('Aucun instrument n’a de groupe. Donnez-en un à chacun (Monde, US, Europe, Obligations…) avec « Modifier » pour voir ici le poids de chaque groupe.', 'No instrument has a group. Give each one (World, US, Europe, Bonds…) with “Edit” to see each group’s weight here.')}</p>
      )}
      {groups.length === 0 ? <Empty>{t('Aucune ligne détenue pour l’instant.', 'No positions held yet.')}</Empty> : (
        <div className="relative overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr><th className={th}>{t('Ligne', 'Position')}</th><th className={`${th} text-right`}>{t('Poids', 'Weight')}</th><th className={`${th} text-right`}>{t('Valeur', 'Value')}</th><th className={`${th} text-right`}>{t('Plus-value', 'Gain')}</th><th className={`${th} text-right`}>{t('Cours', 'Price')}</th><th><span className="sr-only">Actions</span></th></tr></thead>
            {groups.map((g) => (
              <tbody key={g.key} className="divide-y divide-border">
                <tr className="bg-surface-2">
                  <th scope="colgroup" className="px-2 py-1.5 text-left text-xs font-normal">
                    <span className="font-medium">{g.label}</span> <span className="text-muted">· {t(`${g.rows.length} ligne${g.rows.length > 1 ? 's' : ''}`, `${g.rows.length} position${g.rows.length > 1 ? 's' : ''}`)}{g.mark !== undefined && t(` · repère ${share(g.mark)}`, ` · target ${share(g.mark)}`)}</span>
                  </th>
                  <td className="px-2 py-1.5"><Weight value={total > 0 ? (sum(g.rows) / total) * 100 : null} mark={g.mark} /></td>{/* its lines over all lines: the sum of the bars below, whatever the account's own value */}
                  <td className="px-2 py-1.5 text-right text-xs tabular-nums text-muted">{eur(g.total)}</td>
                  <td colSpan={3} />
                </tr>
                {[...g.rows].sort(SORTS[sort]).map((r) => (
                  <Line key={r.p.ticker} r={r} tag={by === 'account' ? r.p.bucket : accountLabel.get(r.p.account) ?? ''} weight={r.value !== null && total > 0 ? (r.value / total) * 100 : null} now={now} onEdit={onEdit} />
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
      {closed.length > 0 && (
        <details className={`${DETAILS} mt-4 text-sm`}>
          <Summary>{t('Lignes soldées', 'Closed positions')} ({closed.length})</Summary>
          <ul className="mt-2 divide-y divide-border">
            {closed.map((i) => (
              <li key={i.ticker} className="flex items-center justify-between gap-3 py-2">
                <span><span className="font-mono text-xs font-medium">{i.ticker}</span> <span className="text-muted">{i.name}</span></span>
                <EditButton label={t(`Modifier l’instrument ${i.ticker}`, `Edit instrument ${i.ticker}`)} onClick={() => onEdit(i.ticker)} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

export type { GroupBy, Sort };
