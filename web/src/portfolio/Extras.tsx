import { useState } from 'react';
import { Card } from '../motion-kit';
import {
  agoText, allocation, daysBetween, eur, longDate, pct, qty, referenceAllocation, share,
  type PfInstrument, type PfPosition, type PfTx, type PfView,
} from '../portfolio-kit';
import { Icon } from '../icons';
import { Badge, Bar, DETAILS, EditButton, Empty, Section, Summary, ghostBtn } from './ui';

const STATUS: Record<string, string> = { watching: 'en suivi' };

function Countdown({ date, now, watching }: { date: string; now: string; watching: boolean }) {
  const d = daysBetween(now, date);
  if (d >= 0) return <span>{d === 0 ? 'aujourd’hui' : `dans ${d} j`}</span>;
  return <span className={watching ? 'font-medium text-warn' : ''}>en retard de {-d} j</span>;
}

export function Pistes({ instruments, positions, now, onEdit }: { instruments: PfInstrument[]; positions: PfPosition[]; now: string; onEdit: (t: string) => void }) {
  const watched = instruments.filter((i) => i.watch === 1);
  return (
    <Section title="Pistes" meta="liste de suivi, jamais détenue">
      {watched.length === 0 ? <Empty>Aucune piste. Cochez « Liste de suivi » sur un instrument pour en suivre une.</Empty> : (
        <ul className="space-y-3">
          {watched.map((i) => {
            const pos = positions.find((p) => p.ticker === i.ticker);
            const n = pos?.watch_note ?? null;
            const price = pos?.quote?.price ?? null;
            const perf = price !== null && n?.intro_price ? (price / n.intro_price - 1) * 100 : null;
            return (
              <li key={i.ticker} className="space-y-1.5 rounded-xl border border-transparent bg-surface-2 p-4 text-sm transition-[border-color,box-shadow] duration-200 ease-out hover:border-accent/40 hover:shadow-lg">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="font-medium">{i.name}</p>
                    <p className="text-xs text-muted"><span className="font-mono">{i.ticker}</span>{n?.status && <> · <Badge>{Object.hasOwn(STATUS, n.status) ? STATUS[n.status] : n.status}</Badge></>}</p>
                  </div>
                  <EditButton label={`Modifier l’instrument ${i.ticker}`} onClick={() => onEdit(i.ticker)} />
                </div>
                {n?.thesis && <p><span className="text-muted">Thèse :</span> {n.thesis}</p>}
                {n?.entry_condition && <p><span className="text-muted">Entrée :</span> {n.entry_condition}</p>}
                {n?.review_by && (
                  <p><span className="text-muted">À trancher avant le</span> {longDate(n.review_by)} · <Countdown date={n.review_by} now={now} watching={n.status === 'watching'} /></p>
                )}
                {price !== null && (
                  <p className="tabular-nums">
                    {eur(price)}
                    {perf !== null && n?.intro_price != null && <span className="text-muted"> · {pct(perf)} depuis l’introduction ({eur(n.intro_price)})</span>}
                  </p>
                )}
                {n && n.log.length > 0 && (
                  <details className={`${DETAILS} text-xs`}>
                    <Summary>Journal ({n.log.length})</Summary>
                    <ul className="mt-1 space-y-0.5">{n.log.map((l, k) => <li key={k}><span className="text-muted">{longDate(l.date)}</span> · {l.note}</li>)}</ul>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

export function Allocation({ positions, profile }: { positions: PfPosition[]; profile: unknown }) {
  const rows = allocation(positions);
  const ref = referenceAllocation(profile);
  return (
    <Section title="Répartition par groupe" meta="lignes détenues et valorisées">
      {rows.length === 0 ? <Empty>Aucune ligne valorisée.</Empty> : (
        <ul className="space-y-3">
          {rows.map((r) => {
            const mark = ref[r.bucket];
            return (
              <li key={r.bucket} className="text-sm">
                <div className="flex flex-wrap justify-between gap-x-3">
                  <span className="font-medium">{r.bucket || 'Sans groupe'}{mark !== undefined && <span className="ml-2 text-xs font-normal text-muted">repère {share(mark)}</span>}</span>
                  <span className="tabular-nums text-muted">{share(r.weight)} · {eur(r.value)}</span>
                </div>
                <div className="mt-1"><Bar value={r.weight} mark={mark} /></div>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

export function Audit({ summary, now }: { summary: NonNullable<PfView['summary']>; now: string }) {
  const [open, setOpen] = useState(false);
  const long = summary.text.split('\n').length > 3 || summary.text.length > 240; // no layout to measure: a heuristic for "more than 3 lines"
  return (
    <Section title="Dernier audit" meta={`${longDate(summary.date)} · ${agoText(daysBetween(summary.date, now))}`}>
      <p className={`text-sm whitespace-pre-line ${open ? '' : 'line-clamp-3'}`}>{summary.text}</p>
      {long && <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="btn mt-2 inline-flex items-center gap-1 text-sm text-accent hover:underline"><Icon name="chevronRight" size={14} className={`transition-transform duration-200 ease-out motion-reduce:transition-none ${open ? '-rotate-90' : 'rotate-90'}`} />{open ? 'Réduire' : 'Lire la suite'}</button>}
    </Section>
  );
}

const th = 'px-3 py-2 text-left text-xs font-medium text-muted';
const num = 'px-3 py-2 text-right tabular-nums whitespace-nowrap';
const td = 'px-3 py-2';
const RECENT = 10;

export function Ledger({ txs, onEdit }: { txs: PfTx[]; onEdit: (t: PfTx) => void }) {
  const [all, setAll] = useState(false);
  const [ticker, setTicker] = useState('');
  if (txs.length === 0) return <Section title="Transactions"><Empty>Aucune transaction. Enregistrez vos achats d’ouverture pour initialiser quantités et PRU.</Empty></Section>;
  const tickers = [...new Set(txs.map((t) => t.ticker))].sort();
  const pick = tickers.includes(ticker) ? ticker : ''; // an edit may have removed the selected ticker
  const list = [...txs].reverse().filter((t) => !pick || t.ticker === pick);
  const rows = all ? list : list.slice(0, RECENT);
  return (
    <Card className="p-6">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg">Transactions</h2>
        <div className="flex items-center gap-3 text-sm text-muted">
          <span>{txs.length} enregistrées · les plus récentes d’abord</span>
          {tickers.length > 1 && (
            <select aria-label="Filtrer par ticker" className="rounded-lg border border-border bg-surface px-2 py-1 text-xs text-fg" value={pick} onChange={(e) => setTicker(e.target.value)}>
              <option value="">Tous les tickers</option>
              {tickers.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          )}
        </div>
      </div>
      <div className="relative overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr><th className={th}>n°</th><th className={th}>Date</th><th className={th}>Sens</th><th className={th}>Ticker</th><th className={`${th} text-right`}>Qté</th><th className={`${th} text-right`}>Prix unitaire</th><th className={`${th} text-right`}>Frais</th><th className={th}>Note</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody className="divide-y divide-border">
            {rows.map((t) => (
              <tr key={t.id} className="transition-colors duration-150 hover:bg-surface-2/60">
                <td className={`${td} text-xs text-muted`}>{t.id}</td>
                <td className={`${td} font-mono text-xs`}>{t.at}</td>
                <td className={`${td} text-xs font-medium ${t.side === 'buy' ? 'text-ok' : 'text-danger'}`}>{t.side === 'buy' ? 'ACHAT' : 'VENTE'}</td>
                <td className={`${td} font-mono text-xs font-medium`}>{t.ticker}</td>
                <td className={num}>{qty(t.quantity)}</td>
                <td className={num}>{eur(t.unitPrice)}</td>
                <td className={num}>{t.fees ? eur(t.fees) : '—'}</td>
                <td className={`${td} text-muted`}>{t.note}</td>
                <td className={td}><EditButton label={`Modifier la transaction ${t.id}`} onClick={() => onEdit(t)} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {list.length > RECENT && (
        <button type="button" className={`${ghostBtn} mt-3 inline-flex items-center gap-1.5`} onClick={() => setAll((a) => !a)}><Icon name="chevronRight" size={14} className={`transition-transform duration-200 ease-out motion-reduce:transition-none ${all ? '-rotate-90' : 'rotate-90'}`} />{all ? 'Réduire' : `Afficher les ${list.length} transactions`}</button>
      )}
    </Card>
  );
}
