import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Me } from '../api';
import { Loading } from '../Loading';
import { Card, Stagger, Title } from '../motion-kit';
import { ValueChart } from '../PortfolioChart';
import { AccountForm, InstrumentForm, SettingsForm, TxForm } from '../PortfolioForms';
import {
  P, eur, pct, qty, readJson, signedEur,
  type PfAccount, type PfJson, type PfPosition, type PfTx, type PfView,
} from '../portfolio-kit';

const th = 'px-3 py-2 text-left text-xs font-medium text-muted';
const num = 'px-3 py-2 text-right tabular-nums whitespace-nowrap';
const td = 'px-3 py-2';
const edit = 'rounded-full border border-border px-2.5 py-0.5 text-xs hover:text-accent';

const Badge = ({ children, tone = 'text-muted' }: { children: ReactNode; tone?: string }) => (
  <span className={`ml-2 rounded-full border border-border px-1.5 py-px align-middle text-[10px] tracking-wide ${tone}`}>{children}</span>
);

function Pnl({ pnl, pct: p }: { pnl: number | null; pct: number | null }) {
  if (pnl === null) return <span className="text-muted">—</span>;
  return (
    <span className={pnl >= 0 ? 'text-ok' : 'text-danger'}>
      {signedEur(pnl)}
      {p !== null && <span className="text-muted"> ({pct(p)})</span>}
    </span>
  );
}

const Section = ({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) => (
  <Card className="p-6">
    <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
      <h2 className="text-lg">{title}</h2>
      {meta && <span className="text-sm text-muted">{meta}</span>}
    </div>
    {children}
  </Card>
);

const Empty = ({ children }: { children: ReactNode }) => <p className="py-6 text-center text-sm text-muted">{children}</p>;

/** ▲/▼: change of latent P&L (value − invested) between the account's last two priced days. */
function trend(series: PfView['series'], id: string): number {
  const s = series.find((x) => x.id === id);
  if (!s || s.points.length < 2) return 0;
  const inv = new Map(s.invested.map((p) => [p.date, p.total]));
  const latent = s.points.map((p) => p.total - (inv.get(p.date) ?? 0));
  return latent[latent.length - 1]! - latent[latent.length - 2]!;
}

function AccountsTable({ accounts, positions, series, onEdit }: { accounts: PfAccount[]; positions: PfPosition[]; series: PfView['series']; onEdit: (a: PfAccount) => void }) {
  if (accounts.length === 0) return <Empty>Aucun compte. Les instruments fonctionnent sans ; créez-en pour suivre la valeur et le versé par enveloppe.</Empty>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead><tr><th className={th}>Compte</th><th className={th}>Type</th><th className={`${th} text-right`}>Lignes</th><th className={`${th} text-right`}>Valeur</th><th className={`${th} text-right`}>Investi</th><th className={`${th} text-right`}>Plus-value</th><th /></tr></thead>
        <tbody className="divide-y divide-border">
          {[...accounts].sort((a, b) => b.value - a.value).map((a) => {
            const d = trend(series, a.id);
            return (
              <tr key={a.id}>
                <td className={td}>{a.label}{a.managed && <Badge>PILOTÉ</Badge>}</td>
                <td className={`${td} text-muted`}>{a.kind || '—'}</td>
                <td className={num}>{positions.filter((p) => p.account === a.id && p.detenu).length}</td>
                <td className={num}>{eur(a.value)}</td>
                <td className={num}>{a.invested ? eur(a.invested) : <span className="text-muted">—</span>}</td>
                <td className={num}>
                  <Pnl pnl={a.pnl} pct={a.pnl_pct} />
                  {d !== 0 && <span title={`${signedEur(d)} depuis le relevé précédent`} className={d > 0 ? 'ml-1 text-ok' : 'ml-1 text-danger'}>{d > 0 ? '▲' : '▼'}</span>}
                </td>
                <td className={td}><button type="button" className={edit} aria-label={`Modifier le compte ${a.label}`} onClick={() => onEdit(a)}>Modifier</button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PositionsTable({ positions, accounts, watched, onEdit }: { positions: PfPosition[]; accounts: PfAccount[]; watched: Set<string>; onEdit: (ticker: string) => void }) {
  if (positions.length === 0) return <Empty>Aucun instrument. Ajoutez-en un ci-dessous, puis enregistrez vos achats d’ouverture.</Empty>;
  const label = new Map(accounts.map((a) => [a.id, a.label]));
  const sorted = [...positions].sort((a, b) => a.account.localeCompare(b.account) || Number(b.detenu) - Number(a.detenu) || a.ticker.localeCompare(b.ticker));
  const now = new Date().toISOString().slice(0, 10);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead><tr><th className={th}>Ticker</th><th className={th}>Nom</th><th className={th}>Compte</th><th className={th}>Groupe</th><th className={`${th} text-right`}>Qté</th><th className={`${th} text-right`}>PRU</th><th className={`${th} text-right`}>Dernier cours</th><th className={`${th} text-right`}>Valeur</th><th className={`${th} text-right`}>Plus-value</th><th /></tr></thead>
        <tbody className="divide-y divide-border">
          {sorted.map((p) => {
            const price = p.quote?.price ?? null;
            const q = p.detenu ? (p.quantite ?? 0) : 0;
            const value = price !== null && q > 0 ? q * price : null;
            const pnl = price !== null && p.pru !== null && q > 0 ? (price - p.pru) * q : null;
            const pnlPct = price !== null && p.pru ? (price / p.pru - 1) * 100 : null;
            const n = p.watch_note;
            return (
              <Fragment key={p.ticker}>
                <tr>
                  <td className={`${td} font-mono text-xs font-medium`}>{p.ticker}{watched.has(p.ticker) && <Badge tone="text-warn">PISTE</Badge>}</td>
                  <td className={td}><div>{p.name}</div>{p.role && <div className="text-xs text-muted">{p.role}</div>}</td>
                  <td className={td}>{label.get(p.account) ?? <span className="text-muted">—</span>}</td>
                  <td className={td}>{p.bucket || <span className="text-muted">—</span>}</td>
                  <td className={num}>{p.detenu ? qty(q) : '—'}</td>
                  <td className={num}>{p.pru !== null ? eur(p.pru) : '—'}</td>
                  <td className={num}>
                    {p.quote ? (
                      <>
                        {eur(p.quote.price)}
                        <div className="text-xs text-muted">{p.quote.as_of}{p.quote.source === 'ledger' ? ' · dernière opération' : ` · ${p.quote.source}`}</div>
                      </>
                    ) : '—'}
                  </td>
                  <td className={num}>{value !== null ? eur(value) : '—'}</td>
                  <td className={num}><Pnl pnl={pnl} pct={pnlPct} /></td>
                  <td className={td}><button type="button" className={edit} aria-label={`Modifier l’instrument ${p.ticker}`} onClick={() => onEdit(p.ticker)}>Modifier</button></td>
                </tr>
                {n && (
                  <tr>
                    <td />
                    <td colSpan={9} className="px-3 pb-3 text-xs text-muted">
                      <span className="font-medium text-fg">Suivi ({n.status})</span>
                      {n.thesis && <> · Thèse : {n.thesis}</>}
                      {n.entry_condition && <> · Entrée : {n.entry_condition}</>}
                      {n.review_by && <> · À trancher avant le <span className={n.review_by < now && n.status === 'watching' ? 'text-warn' : ''}>{n.review_by}</span></>}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Ledger({ txs, onEdit }: { txs: PfTx[]; onEdit: (t: PfTx) => void }) {
  if (txs.length === 0) return <Empty>Aucune transaction. Enregistrez vos achats d’ouverture pour initialiser quantités et PRU.</Empty>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead><tr><th className={th}>n°</th><th className={th}>Date</th><th className={th}>Sens</th><th className={th}>Ticker</th><th className={`${th} text-right`}>Qté</th><th className={`${th} text-right`}>Prix unitaire</th><th className={`${th} text-right`}>Frais</th><th className={th}>Note</th><th /></tr></thead>
        <tbody className="divide-y divide-border">
          {[...txs].reverse().map((t) => (
            <tr key={t.id}>
              <td className={`${td} text-xs text-muted`}>{t.id}</td>
              <td className={`${td} font-mono text-xs`}>{t.at}</td>
              <td className={`${td} text-xs font-medium ${t.side === 'buy' ? 'text-ok' : 'text-danger'}`}>{t.side === 'buy' ? 'ACHAT' : 'VENTE'}</td>
              <td className={`${td} font-mono text-xs font-medium`}>{t.ticker}</td>
              <td className={num}>{qty(t.quantity)}</td>
              <td className={num}>{eur(t.unitPrice)}</td>
              <td className={num}>{t.fees ? eur(t.fees) : '—'}</td>
              <td className={`${td} text-muted`}>{t.note}</td>
              <td className={td}><button type="button" className={edit} aria-label={`Modifier la transaction ${t.id}`} onClick={() => onEdit(t)}>Modifier</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PortfolioScreen({ me = null, meFailed = false }: { me?: Me | null; meFailed?: boolean }) {
  const wanted = me?.runner === true;
  const [data, setData] = useState<{ pf: PfJson; view: PfView } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editAcc, setEditAcc] = useState<PfAccount | null>(null);
  const [editTx, setEditTx] = useState<PfTx | null>(null);
  const [editInstr, setEditInstr] = useState<string | null>(null);
  const forms = useRef<HTMLDivElement>(null);

  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const [pf, view] = await Promise.all([readJson<PfJson>('/ui/runner/portfolio.json'), readJson<PfView>(`${P}/view.json`)]);
      if (mine !== seq.current) return;
      setData({ pf, view });
      setError(null);
    } catch (e) {
      if (mine === seq.current) setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    if (wanted) void refresh();
  }, [wanted, refresh]);

  const gotoForms = () => forms.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });

  if (me && !wanted) return (
    <div className="space-y-6">
      <Title text="Mon" accent="portefeuille" />
      <p role="alert">Le runner n’est pas disponible pour cette session.</p>
    </div>
  );
  const body = () => {
    if (!data) return null;
    const { pf, view } = data;
    const held = pf.positions.filter((p) => p.detenu && p.quote);
    const totalValue = held.reduce((n, p) => n + (p.quantite ?? 0) * p.quote!.price, 0);
    const totalPnl = held.reduce((n, p) => (p.pru === null ? n : n + (p.quote!.price - p.pru) * (p.quantite ?? 0)), 0);
    const watched = new Set(view.instruments.filter((i) => i.watch === 1).map((i) => i.ticker));
    const days = new Set(view.series.flatMap((s) => s.points.map((p) => p.date)));
    return (
      <Stagger className="space-y-5">
        <Section title="Valeur du portefeuille" meta={days.size ? `${days.size} jours de relevés` : 'relevés quotidiens des cours'}>
          <ValueChart series={view.series} order={[...pf.accounts].map((a) => a.id).sort()} />
          {view.summary && (
            <div className="mt-4 rounded-lg border border-border bg-surface-2 p-4">
              <p className="text-xs text-muted">Résumé de l’audit · {view.summary.date}</p>
              <p className="mt-1.5 text-sm whitespace-pre-line">{view.summary.text}</p>
            </div>
          )}
        </Section>
        <Section title="Comptes" meta={pf.accounts.length ? `${pf.accounts.length} enveloppes` : 'PEA, CTO, assurance vie, PER…'}>
          <AccountsTable accounts={pf.accounts} positions={pf.positions} series={view.series} onEdit={(a) => { setEditAcc(a); gotoForms(); }} />
        </Section>
        <Section title="Positions" meta={`${held.length} détenues · ${eur(totalValue)} · plus-value ${signedEur(totalPnl)}`}>
          <PositionsTable positions={pf.positions} accounts={pf.accounts} watched={watched} onEdit={(t) => { setEditInstr(t); gotoForms(); }} />
        </Section>
        <div ref={forms} className="grid gap-5 lg:grid-cols-2">
          <Card className="p-6">
            <TxForm instruments={view.instruments} accounts={pf.accounts} editing={editTx} onDone={() => void refresh()} onCancel={() => setEditTx(null)} />
          </Card>
          <Card className="p-6">
            <InstrumentForm instruments={view.instruments} accounts={pf.accounts} positions={pf.positions} editing={editInstr} onDone={() => void refresh()} onCancel={() => setEditInstr(null)} />
          </Card>
        </div>
        <Card className="p-6">
          <AccountForm editing={editAcc} onDone={() => void refresh()} onCancel={() => setEditAcc(null)} />
        </Card>
        <Section title="Transactions" meta={`${pf.transactions.length} enregistrées · les plus récentes d’abord`}>
          <Ledger txs={pf.transactions} onEdit={(t) => { setEditTx(t); gotoForms(); }} />
        </Section>
        <Card className="p-6">
          <details>
            <summary className="cursor-pointer text-lg">Profil d’investisseur et sources (JSON)</summary>
            <div className="mt-4">
              <SettingsForm settings={view.settings} onDone={() => void refresh()} />
            </div>
          </details>
        </Card>
      </Stagger>
    );
  };
  return (
    <div className="space-y-6">
      <Title text="Mon" accent="portefeuille" />
      {meFailed && <p role="alert">Runner indisponible.</p>}
      {error && !data && <p role="alert">Runner indisponible ({error}).</p>}
      {!data && !error && !meFailed && <Loading />}
      {body()}
    </div>
  );
}
