import { useRef, useState, type UIEvent } from 'react';
import { t } from '../i18n';
import { Card } from '../motion-kit';
import { agoText, daysBetween, eur, longDate, pct, qty, type PfInstrument, type PfPosition, type PfTx, type PfView } from '../portfolio-kit';
import { Icon, type IconName } from '../icons';
import { renderInline } from '../inline-md';
import { Badge, DETAILS, EditButton, Empty, Section, Summary, ghostBtn } from './ui';

const STATUS: Record<string, string> = { watching: t('en suivi', 'watching') };
/** The audit's read of the thesis. Icon and words carry it, colour only reinforces. */
const CONFIDENCE: Record<string, { label: string; icon: IconName; tone: string }> = {
  high: { label: t('Confiance forte', 'High confidence'), icon: 'circleCheck', tone: 'text-ok' },
  medium: { label: t('Confiance moyenne', 'Medium confidence'), icon: 'eye', tone: 'text-warn' },
  low: { label: t('Confiance faible', 'Low confidence'), icon: 'circleAlert', tone: 'text-danger' },
};
const navBtn = 'btn inline-flex rounded-full border border-border p-1.5 text-fg hover:border-accent hover:text-accent disabled:hover:border-border disabled:hover:text-fg';

function Countdown({ date, now, watching }: { date: string; now: string; watching: boolean }) {
  const d = daysBetween(now, date);
  if (d >= 0) return <span>{d === 0 ? t('aujourd’hui', 'today') : t(`dans ${d} j`, `in ${d} d`)}</span>;
  return <span className={watching ? 'font-medium text-warn' : ''}>{t(`en retard de ${-d} j`, `${-d} d overdue`)}</span>;
}

/** Past this, a thesis or an entry condition may run over the 4 lines a card shows. */
// shortcut: judged on length, so a text that fits its 4 lines anyway still gets a toggle that changes nothing; measure the paragraphs if that becomes a nuisance.
const CLAMP_AT = 120;

/** One piste. The short facts come first (they are what one scans from card to card); the two texts sit side by side on a wide screen, cut to 4 lines until opened. */
function PisteCard({ i, p, now, solo, onEdit }: { i: PfInstrument; p: PfPosition | undefined; now: string; solo: boolean; onEdit: (t: string) => void }) {
  const [open, setOpen] = useState(false);
  const n = p?.watch_note ?? null;
  const price = p?.quote?.price ?? null;
  const perf = price !== null && n?.intro_price ? (price / n.intro_price - 1) * 100 : null;
  const conf = n?.confidence && Object.hasOwn(CONFIDENCE, n.confidence) ? CONFIDENCE[n.confidence] : undefined;
  const long = (n?.thesis.length ?? 0) > CLAMP_AT || (n?.entry_condition.length ?? 0) > CLAMP_AT;
  const clamp = open ? '' : 'line-clamp-4';
  return (
    <li className={`${solo ? 'basis-full' : 'basis-[88%]'} shrink-0 snap-start space-y-2 rounded-xl border border-transparent bg-surface-2 p-4 text-sm transition-[border-color] duration-200 ease-out hover:border-accent/40`}>
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="font-medium">{i.name}</p>
          <p className="text-xs text-muted"><span className="font-mono">{i.ticker}</span>{n?.status && <> · <Badge>{Object.hasOwn(STATUS, n.status) ? STATUS[n.status] : n.status}</Badge></>}</p>
        </div>
        <EditButton label={t(`Modifier l’instrument ${i.ticker}`, `Edit instrument ${i.ticker}`)} onClick={() => onEdit(i.ticker)} />
      </div>
      {conf && <p className={`inline-flex items-center gap-1.5 rounded-full border border-current/30 px-2.5 py-0.5 text-xs font-medium ${conf.tone}`}><Icon name={conf.icon} size={14} />{conf.label}</p>}
      <div className="flex flex-wrap gap-x-6 gap-y-1">
        {price !== null && (
          <p className="tabular-nums">
            {eur(price)}
            {perf !== null && n?.intro_price != null && <span className="text-muted"> · {pct(perf)} {t('depuis l’introduction', 'since introduction')} ({eur(n.intro_price)})</span>}
          </p>
        )}
        {n?.review_by && (
          <p><span className="text-muted">{t('L’audit tranche avant le', 'The audit decides by')}</span> {longDate(n.review_by)} · <Countdown date={n.review_by} now={now} watching={n.status === 'watching'} /></p>
        )}
      </div>
      {(n?.thesis || n?.entry_condition) && (
        <div className="grid gap-x-8 gap-y-1.5 lg:grid-cols-2">
          {n.thesis && <p className={clamp}><span className="text-muted">{t('Thèse :', 'Thesis:')}</span> {n.thesis}</p>}
          {n.entry_condition && <p className={clamp}><span className="text-muted">{t('Entrée :', 'Entry:')}</span> {n.entry_condition}</p>}
        </div>
      )}
      {long && <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="btn inline-flex items-center gap-1 text-accent hover:underline"><Icon name="chevronRight" size={14} className={`transition-transform duration-200 ease-out motion-reduce:transition-none ${open ? '-rotate-90' : 'rotate-90'}`} />{open ? t('Réduire', 'Collapse') : t('Lire la suite', 'Read more')}</button>}
      {n && n.log.length > 0 && (
        <details className={`${DETAILS} text-xs`}>
          <Summary>{t('Journal', 'Log')} ({n.log.length})</Summary>
          <ul className="mt-1 space-y-0.5">{n.log.map((l, k) => <li key={k}><span className="text-muted">{longDate(l.date)}</span> · {l.note}</li>)}</ul>
        </details>
      )}
    </li>
  );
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
    <Section title={t('Pistes', 'Leads')} meta={t('liste de suivi, jamais détenue', 'watchlist, never held')}>
      {watched.length === 0 ? <Empty>{t('Aucune piste. Cochez « Liste de suivi » sur un instrument pour en suivre une.', 'No leads. Tick “Watchlist only” on an instrument to follow one.')}</Empty> : (
        <>
        {active.length === 0 && <Empty>{t('Aucune piste active.', 'No active leads.')}</Empty>}
        <ul ref={rail} onScroll={onScroll} className="flex snap-x snap-mandatory items-start gap-3 overflow-x-auto scroll-smooth [scrollbar-width:none] motion-reduce:scroll-auto">{/* items-start: a card opened by its reader must not stretch the others into empty boxes */}
          {active.map((i) => <PisteCard key={i.ticker} i={i} p={pos.get(i.ticker)} now={now} solo={last === 0} onEdit={onEdit} />)}
        </ul>
        {last > 0 && (
          <div className="mt-3 flex items-center justify-center gap-3 text-sm text-muted">
            <button type="button" aria-label={t('Piste précédente', 'Previous lead')} disabled={at <= 0} onClick={() => go(at - 1)} className={navBtn}><Icon name="chevronRight" size={14} className="rotate-180" /></button>
            <span className="tabular-nums" aria-live="polite">{Math.min(at, last) + 1} / {active.length}</span>
            <button type="button" aria-label={t('Piste suivante', 'Next lead')} disabled={at >= last} onClick={() => go(at + 1)} className={navBtn}><Icon name="chevronRight" size={14} /></button>
          </div>
        )}
        {dropped.length > 0 && (
          <details className={`${DETAILS} mt-4 text-sm`}>
            <Summary>{t('Pistes retirées par l’audit', 'Leads dropped by the audit')} ({dropped.length})</Summary>
            <ul className="mt-2 divide-y divide-border">
              {dropped.map((i) => (
                <li key={i.ticker} className="flex items-center justify-between gap-3 py-2">
                  <span><span className="font-mono text-xs font-medium">{i.ticker}</span> <span className="text-muted">{i.name}</span></span>
                  <EditButton label={t(`Modifier l’instrument ${i.ticker}`, `Edit instrument ${i.ticker}`)} onClick={() => onEdit(i.ticker)} />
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

/** The audit's executive summary. Its line 1 is the next best action (the audit prompt's contract): shown large, the other lines folded. */
export function Audit({ summary, now }: { summary: NonNullable<PfView['summary']>; now: string }) {
  const [first = '', ...rest] = summary.text.split('\n').map((l) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s+/, '').trim()).filter(Boolean); // list markers dropped
  const lead = /^\*\*(.+?)\*\*\s*(.*)$/.exec(first); // "**Titre.** détail"
  const title = lead?.[1] ?? first;
  const detail = lead?.[2] ?? '';
  const calm = /aucune action|rien [àa] faire|no action|nothing to do/i.test(title); // nothing to do today: same card, quieter
  return (
    <Card className="relative overflow-hidden p-6 pl-7">
      <span aria-hidden className={`pointer-events-none absolute inset-y-0 left-0 w-1.5 ${calm ? 'bg-ok' : 'bg-accent'}`} />
      {!calm && <span aria-hidden className="pointer-events-none absolute inset-0 bg-linear-to-r from-accent/10 to-transparent to-60%" />}
      <div className="relative">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className={`flex items-center gap-1.5 text-xs font-semibold tracking-widest uppercase ${calm ? 'text-ok' : 'text-accent'}`}><Icon name={calm ? 'circleCheck' : 'flag'} size={14} />{t('Prochaine meilleure action', 'Next best action')}</h2>
          <span className="text-sm text-muted">{t('Audit du', 'Audit of')} {longDate(summary.date)} · {agoText(daysBetween(summary.date, now))}</span>
        </div>
        <p className="mt-2 text-2xl leading-snug font-medium">{renderInline(title, 't')}</p>
        {detail && <p className="mt-2 max-w-prose">{renderInline(detail, 'd')}</p>}
        {rest.length > 0 && (
          <details className={`${DETAILS} mt-4 text-sm`}>
            <Summary>{t('Reste du résumé', 'Rest of the summary')} ({rest.length})</Summary>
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
  if (txs.length === 0) return <Section title={t('Transactions', 'Transactions')}><Empty>{t('Aucune transaction. Enregistrez vos achats d’ouverture pour initialiser quantités et PRU.', 'No transactions. Record your opening purchases to initialise quantities and avg. cost.')}</Empty></Section>;
  const tickers = [...new Set(txs.map((t) => t.ticker))].sort();
  const pick = tickers.includes(ticker) ? ticker : ''; // an edit may have removed the selected ticker
  const list = [...txs].reverse().filter((t) => !pick || t.ticker === pick);
  const rows = all ? list : list.slice(0, RECENT);
  return (
    <Card className="p-6">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg">{t('Transactions', 'Transactions')}</h2>
        <div className="flex items-center gap-3 text-sm text-muted">
          <span>{txs.length} {t('enregistrées · les plus récentes d’abord', 'recorded · most recent first')}</span>
          {tickers.length > 1 && (
            <select aria-label={t('Filtrer par ticker', 'Filter by ticker')} className="rounded-lg border border-border bg-surface px-2 py-1 text-xs text-fg" value={pick} onChange={(e) => setTicker(e.target.value)}>
              <option value="">{t('Tous les tickers', 'All tickers')}</option>
              {tickers.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          )}
        </div>
      </div>
      <div className="relative overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr><th className={th}>n°</th><th className={th}>{t('Date', 'Date')}</th><th className={th}>{t('Sens', 'Side')}</th><th className={th}>Ticker</th><th className={`${th} text-right`}>{t('Qté', 'Qty')}</th><th className={`${th} text-right`}>{t('Prix unitaire', 'Unit price')}</th><th className={`${th} text-right`}>{t('Frais', 'Fees')}</th><th className={th}>Note</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody className="divide-y divide-border">
            {rows.map((tx) => (
              <tr key={tx.id} className="transition-colors duration-150 hover:bg-surface-2/60">
                <td className={`${td} text-xs text-muted`}>{tx.id}</td>
                <td className={`${td} font-mono text-xs`}>{tx.at}</td>
                <td className={`${td} text-xs font-medium ${tx.side === 'buy' ? 'text-ok' : 'text-danger'}`}>{tx.side === 'buy' ? t('ACHAT', 'BUY') : t('VENTE', 'SELL')}</td>
                <td className={`${td} font-mono text-xs font-medium`}>{tx.ticker}</td>
                <td className={num}>{qty(tx.quantity)}</td>
                <td className={num}>{eur(tx.unitPrice)}</td>
                <td className={num}>{tx.fees ? eur(tx.fees) : '—'}</td>
                <td className={`${td} text-muted`}>{tx.internal && <span className="mr-1.5 rounded border border-border px-1 text-[11px]">{t('interne', 'internal')}</span>}{tx.note}</td>
                <td className={td}><EditButton label={t(`Modifier la transaction ${tx.id}`, `Edit transaction ${tx.id}`)} onClick={() => onEdit(tx)} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {list.length > RECENT && (
        <button type="button" className={`${ghostBtn} mt-3 inline-flex items-center gap-1.5`} onClick={() => setAll((a) => !a)}><Icon name="chevronRight" size={14} className={`transition-transform duration-200 ease-out motion-reduce:transition-none ${all ? '-rotate-90' : 'rotate-90'}`} />{all ? t('Réduire', 'Collapse') : t(`Afficher les ${list.length} transactions`, `Show all ${list.length} transactions`)}</button>
      )}
    </Card>
  );
}
