import { useCallback, useEffect, useRef, useState } from 'react';
import type { Me } from '../api';
import { Icon } from '../icons';
import { Loading } from '../Loading';
import { Card, Stagger, Title } from '../motion-kit';
import { ValueChart } from '../PortfolioChart';
import { AccountForm, InstrumentForm, SettingsForm, TxForm } from '../PortfolioForms';
import { P, portfolioTotals, readJson, today, type PfAccount, type PfJson, type PfTx, type PfView } from '../portfolio-kit';
import { Dialog } from '../runner-kit';
import { AccountCards } from '../portfolio/Accounts';
import { Allocation, Audit, Ledger, Pistes } from '../portfolio/Extras';
import { Headline } from '../portfolio/Headline';
import { Positions, type GroupBy, type Sort } from '../portfolio/Positions';
import { DETAILS, Section, Summary } from '../portfolio/ui';

/** Which entry form is open (mounted only then), and what it edits. */
type Dlg = { kind: 'tx'; tx: PfTx | null } | { kind: 'instr'; ticker: string | null } | { kind: 'acc'; acc: PfAccount | null };
const DLG_TITLE = { tx: 'Transaction', instr: 'Instrument', acc: 'Compte' } as const;

const primary = 'btn inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-sm text-accent-fg hover:brightness-110';
const ghost = 'btn inline-flex items-center gap-1.5 rounded-full border border-border px-4 py-1.5 text-sm hover:border-accent hover:text-accent';

function Body({ pf, view, day, refresh }: { pf: PfJson; view: PfView; day: string; refresh: () => Promise<void> }) {
  const [dlg, setDlg] = useState<Dlg | null>(null);
  const [sort, setSort] = useState<Sort>('value');
  const [by, setBy] = useState<GroupBy>('account');
  const close = () => setDlg(null);
  const done = () => void refresh();
  const totals = portfolioTotals(pf, view.series, day);
  const held = pf.positions.filter((p) => p.detenu);
  const days = new Set(view.series.flatMap((s) => s.points.map((p) => p.date)));
  const editInstr = (ticker: string) => setDlg({ kind: 'instr', ticker });
  return (
    <>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Saisie">
        <button type="button" className={primary} aria-label="Ajouter une transaction" onClick={() => setDlg({ kind: 'tx', tx: null })}><Icon name="plus" />Transaction</button>
        <button type="button" className={ghost} aria-label="Ajouter un instrument" onClick={() => setDlg({ kind: 'instr', ticker: null })}><Icon name="plus" />Instrument</button>
        <button type="button" className={ghost} aria-label="Ajouter un compte" onClick={() => setDlg({ kind: 'acc', acc: null })}><Icon name="plus" />Compte</button>
      </div>
      <Stagger className="space-y-5">
        {view.summary && <Audit summary={view.summary} now={day} />}
        <Headline t={totals} />
        <Section title="Valeur du portefeuille" meta={days.size ? `${days.size} jours de relevés` : 'relevés quotidiens des cours'}>
          <ValueChart series={view.series} order={pf.accounts.map((a) => a.id).sort()} />
        </Section>
        <Section title="Comptes" meta={pf.accounts.length ? `${pf.accounts.length} enveloppes` : 'PEA, CTO, assurance vie, PER…'}>
          <AccountCards accounts={pf.accounts} positions={pf.positions} series={view.series} total={totals.value} onEdit={(acc) => setDlg({ kind: 'acc', acc })} />
        </Section>
        <Section
          title="Positions"
          meta={
            <span className="flex items-center gap-2">
              {held.length} détenues
              <select aria-label="Regrouper les lignes" className="rounded-lg border border-border bg-surface px-2 py-1 text-xs text-fg" value={by} onChange={(e) => setBy(e.target.value as GroupBy)}>
                <option value="account">Regrouper : compte</option>
                <option value="bucket">Regrouper : groupe</option>
              </select>
              <select aria-label="Trier les lignes" className="rounded-lg border border-border bg-surface px-2 py-1 text-xs text-fg" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                <option value="value">Tri : valeur</option>
                <option value="gain">Tri : plus-value %</option>
                <option value="name">Tri : nom</option>
              </select>
            </span>
          }
        >
          <Positions positions={pf.positions} accounts={pf.accounts} instruments={view.instruments} now={day} sort={sort} by={by} onEdit={editInstr} />
        </Section>
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">{/* grid-cols-1: minmax(0,1fr), so the pistes rail scrolls instead of widening the page */}
          <Pistes instruments={view.instruments} positions={pf.positions} now={day} onEdit={editInstr} />
          <Allocation positions={pf.positions} profile={view.settings.profile} />
        </div>
        <Ledger txs={pf.transactions} onEdit={(tx) => setDlg({ kind: 'tx', tx })} />
        <Card className="p-6">
          <details className={DETAILS}>
            <Summary className="text-lg text-fg">Profil d’investisseur et sources (JSON)</Summary>
            <div className="mt-4">
              <SettingsForm settings={view.settings} onDone={done} />
            </div>
          </details>
        </Card>
      </Stagger>
      {dlg && (
        <Dialog title={DLG_TITLE[dlg.kind]} onClose={close} className="max-w-3xl">
          <div className="relative">
            <button type="button" aria-label="Fermer" onClick={close} className="btn absolute top-0 right-0 rounded-full p-1 text-muted hover:text-fg"><Icon name="x" /></button>
            {dlg.kind === 'tx' && <TxForm instruments={view.instruments} accounts={pf.accounts} editing={dlg.tx} onDone={done} onCancel={close} />}
            {dlg.kind === 'instr' && <InstrumentForm instruments={view.instruments} accounts={pf.accounts} positions={pf.positions} editing={dlg.ticker} onDone={done} onCancel={close} />}
            {dlg.kind === 'acc' && <AccountForm editing={dlg.acc} onDone={done} onCancel={close} />}
          </div>
        </Dialog>
      )}
    </>
  );
}

export function PortfolioScreen({ me = null, meFailed = false, day = today() }: { me?: Me | null; meFailed?: boolean; day?: string }) {
  const wanted = me?.runner === true;
  const [data, setData] = useState<{ pf: PfJson; view: PfView } | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  if (me && !wanted) return (
    <div className="space-y-6">
      <Title text="Mon" accent="portefeuille" />
      <p role="alert">Le runner n’est pas disponible pour cette session.</p>
    </div>
  );
  return (
    <div className="space-y-6">
      <Title text="Mon" accent="portefeuille" />
      {meFailed && <p role="alert">Runner indisponible.</p>}
      {error && !data && <p role="alert">Runner indisponible ({error}).</p>}
      {!data && !error && !meFailed && <Loading />}
      {data && <Body pf={data.pf} view={data.view} day={day} refresh={refresh} />}
    </div>
  );
}
