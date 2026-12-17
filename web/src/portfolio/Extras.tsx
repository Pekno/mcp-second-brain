import { useRef, useState, type UIEvent } from 'react';
import { Card } from '../motion-kit';
import {
  agoText, allocation, daysBetween, eur, longDate, pct, qty, referenceAllocation, share,
  type PfInstrument, type PfPosition, type PfTx, type PfView,
} from '../portfolio-kit';
import { Icon, type IconName } from '../icons';
import { renderInline } from '../inline-md';
import { Badge, Bar, DETAILS, EditButton, Empty, Section, Summary, ghostBtn } from './ui';

const STATUS: Record<string, string> = { watching: 'en suivi' };
/** The audit's read of the thesis. Icon and words carry it, colour only reinforces. */
const CONFIDENCE: Record<string, { label: string; icon: IconName; tone: string }> = {
  high: { label: 'Confiance forte', icon: 'circleCheck', tone: 'text-ok' },
  medium: { label: 'Confiance moyenne', icon: 'eye', tone: 'text-warn' },
  low: { label: 'Confiance faible', icon: 'circleAlert', tone: 'text-danger' },
};
const navBtn = 'btn inline-flex rounded-full border border-border p-1.5 text-fg hover:border-accent hover:text-accent disabled:hover:border-border disabled:hover:text-fg';

function Countdown({ date, now, watching }: { date: string; now: string; watching: boolean }) {
  const d = daysBetween(now, date);
  if (d >= 0) return <span>{d === 0 ? 'aujourd’hui' : `dans ${d} j`}</span>;
  return <span className={watching ? 'font-medium text-warn' : ''}>en retard de {-d} j</span>;
}

export function Pistes({ instruments, positions, now, onEdit }: { instruments: PfInstrument[]; positions: PfPosition[]; now: string; onEdit: (t: string) => void }) {
  const pos = new Map(positions.map((p) => [p.ticker, p]));
  const watched = instruments.filter((i) => i.watch === 1);
  const isDropped = (i: PfInstrument) => pos.get(i.ticker)?.watch_note?.status === 'dropped';
  const due = (i: PfInstrument) => pos.get(i.ticker)?.watch_note?.review_by || '9999'; // no deadline: last
  // The carousel is for pistes still in play, nearest decision first (so overdue ones lead); dropped ones are folded below.
  const active = watched.filter((i) => !isDropped(i)).sort((a, b) => due(a).localeCompare(due(b)));
  const dropped = watched.filter(isDropped);
  const rail = useRef<HTMLUListElement>(null);
  const [at, setAt] = useState(0);
  const last = active.length - 1;
  const go = (k: number) => rail.current?.children[k]?.scrollIntoView?.({ inline: 'start', block: 'nearest' });
  // Position as a share of the scrollable width: the last card stops flush right, short of its own snap point.
  const onScroll = (e: UIEvent<HTMLUListElement>) => {
    const el = e.currentTarget;
    setAt(Math.round((el.scrollLeft / (el.scrollWidth - el.clientWidth)) * last) || 0);
  };
  return (
    <Section title="Pistes" meta="liste de suivi, jamais détenue">
      {watched.length === 0 ? <Empty>Aucune piste. Cochez « Liste de suivi » sur un instrument pour en suivre une.</Empty> : (
        <>
        {active.length === 0 && <Empty>Aucune piste active.</Empty>}
        <ul ref={rail} onScroll={onScroll} className="flex snap-x snap-mandatory gap-3 overflow-x-auto scroll-smooth [scrollbar-width:none] motion-reduce:scroll-auto">
          {active.map((i) => {
            const p = pos.get(i.ticker);
            const n = p?.watch_note ?? null;
            const price = p?.quote?.price ?? null;
            const perf = price !== null && n?.intro_price ? (price / n.intro_price - 1) * 100 : null;
            const conf = n?.confidence && Object.hasOwn(CONFIDENCE, n.confidence) ? CONFIDENCE[n.confidence] : undefined;
            return (
              <li key={i.ticker} className={`${last > 0 ? 'basis-[88%]' : 'basis-full'} shrink-0 snap-start space-y-1.5 rounded-xl border border-transparent bg-surface-2 p-4 text-sm transition-[border-color] duration-200 ease-out hover:border-accent/40`}>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="font-medium">{i.name}</p>
                    <p className="text-xs text-muted"><span className="font-mono">{i.ticker}</span>{n?.status && <> · <Badge>{Object.hasOwn(STATUS, n.status) ? STATUS[n.status] : n.status}</Badge></>}</p>
                  </div>
                  <EditButton label={`Modifier l’instrument ${i.ticker}`} onClick={() => onEdit(i.ticker)} />
                </div>
                {conf && <p className={`inline-flex items-center gap-1.5 rounded-full border border-current/30 px-2.5 py-0.5 text-xs font-medium ${conf.tone}`}><Icon name={conf.icon} size={14} />{conf.label}</p>}
                {n?.thesis && <p><span className="text-muted">Thèse :</span> {n.thesis}</p>}
                {n?.entry_condition && <p><span className="text-muted">Entrée :</span> {n.entry_condition}</p>}
                {n?.review_by && (
                  <p><span className="text-muted">L’audit tranche avant le</span> {longDate(n.review_by)} · <Countdown date={n.review_by} now={now} watching={n.status === 'watching'} /></p>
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
        {last > 0 && (
          <div className="mt-3 flex items-center justify-center gap-3 text-sm text-muted">
            <button type="button" aria-label="Piste précédente" disabled={at <= 0} onClick={() => go(at - 1)} className={navBtn}><Icon name="chevronRight" size={14} className="rotate-180" /></button>
            <span className="tabular-nums" aria-live="polite">{Math.min(at, last) + 1} / {active.length}</span>
            <button type="button" aria-label="Piste suivante" disabled={at >= last} onClick={() => go(at + 1)} className={navBtn}><Icon name="chevronRight" size={14} /></button>
          </div>
        )}
        {dropped.length > 0 && (
          <details className={`${DETAILS} mt-4 text-sm`}>
            <Summary>Pistes retirées par l’audit ({dropped.length})</Summary>
            <ul className="mt-2 divide-y divide-border">
              {dropped.map((i) => (
                <li key={i.ticker} className="flex items-center justify-between gap-3 py-2">
                  <span><span className="font-mono text-xs font-medium">{i.ticker}</span> <span className="text-muted">{i.name}</span></span>
                  <EditButton label={`Modifier l’instrument ${i.ticker}`} onClick={() => onEdit(i.ticker)} />
                </li>
              ))}
            </ul>
          </details>
        )}
        </>
      )}
    </Section>
  );
}

export function Allocation({ positions, profile }: { positions: PfPosition[]; profile: unknown }) {
  const rows = allocation(positions);
  const ref = referenceAllocation(profile);
  return (
    <Section title="Répartition par groupe" meta="lignes détenues et valorisées">
      {rows.length === 0 ? <Empty>Aucune ligne valorisée.</Empty> : rows.every((r) => !r.bucket) ? (
        <Empty>Aucun instrument n’a de groupe. Donnez-en un à chacun (Monde, US, Europe, Obligations…) avec « Modifier » pour voir ici le poids de chaque groupe.</Empty>
      ) : (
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

/** The audit's executive summary. Its line 1 is the next best action (the audit prompt's contract): shown large, the other lines folded. */
export function Audit({ summary, now }: { summary: NonNullable<PfView['summary']>; now: string }) {
  const [first = '', ...rest] = summary.text.split('\n').map((l) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s+/, '').trim()).filter(Boolean); // list markers dropped
  const lead = /^\*\*(.+?)\*\*\s*(.*)$/.exec(first); // "**Titre.** détail"
  const title = lead?.[1] ?? first;
  const detail = lead?.[2] ?? '';
  const calm = /aucune action|rien [àa] faire/i.test(title); // nothing to do today: same card, quieter
  return (
    <Card className="relative overflow-hidden p-6 pl-7">
      <span aria-hidden className={`pointer-events-none absolute inset-y-0 left-0 w-1.5 ${calm ? 'bg-ok' : 'bg-accent'}`} />
      {!calm && <span aria-hidden className="pointer-events-none absolute inset-0 bg-linear-to-r from-accent/10 to-transparent to-60%" />}
      <div className="relative">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className={`flex items-center gap-1.5 text-xs font-semibold tracking-widest uppercase ${calm ? 'text-ok' : 'text-accent'}`}><Icon name={calm ? 'circleCheck' : 'flag'} size={14} />Prochaine meilleure action</h2>
          <span className="text-sm text-muted">Audit du {longDate(summary.date)} · {agoText(daysBetween(summary.date, now))}</span>
        </div>
        <p className="mt-2 text-2xl leading-snug font-medium">{renderInline(title, 't')}</p>
        {detail && <p className="mt-2 max-w-prose">{renderInline(detail, 'd')}</p>}
        {rest.length > 0 && (
          <details className={`${DETAILS} mt-4 text-sm`}>
            <Summary>Reste du résumé ({rest.length})</Summary>
            <ul className="mt-2 space-y-1.5">{rest.map((l, k) => <li key={k}>{renderInline(l, `${k}-`)}</li>)}</ul>
          </details>
        )}
      </div>
    </Card>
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
