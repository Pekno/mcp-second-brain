import { useCallback, useEffect, useRef, useState } from 'react';
import type { Me } from '../api';
import { t } from '../i18n';
import { Icon } from '../icons';
import { Loading } from '../Loading';
import { Card, Stagger, Title } from '../motion-kit';
import { ValueChart } from '../PortfolioChart';
import { AccountForm, InstrumentForm, SettingsForm, TxForm } from '../PortfolioForms';
import { P, portfolioTotals, readJson, referenceAllocation, today, type PfAccount, type PfJson, type PfTx, type PfView } from '../portfolio-kit';
import { Dialog } from '../runner-kit';
import { AccountCards } from '../portfolio/Accounts';
import { Audit, Ledger, Pistes } from '../portfolio/Extras';
import { Headline } from '../portfolio/Headline';
import { Positions, type GroupBy, type Sort } from '../portfolio/Positions';
import { DETAILS, Section, Summary } from '../portfolio/ui';

/** Which entry form is open (mounted only then), and what it edits. */
type Dlg = { kind: 'tx'; tx: PfTx | null } | { kind: 'instr'; ticker: string | null } | { kind: 'acc'; acc: PfAccount | null };
const DLG_TITLE = { tx: t('Transaction', 'Transaction'), instr: t('Instrument', 'Instrument'), acc: t('Compte', 'Account') } as const;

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
      <div className="flex flex-wrap gap-2" role="group" aria-label={t('Saisie', 'Entry')}>
        <button type="button" className={primary} aria-label={t('Ajouter une transaction', 'Add a transaction')} onClick={() => setDlg({ kind: 'tx', tx: null })}><Icon name="plus" />{t('Transaction', 'Transaction')}</button>
        <button type="button" className={ghost} aria-label={t('Ajouter un instrument', 'Add an instrument')} onClick={() => setDlg({ kind: 'instr', ticker: null })}><Icon name="plus" />{t('Instrument', 'Instrument')}</button>
        <button type="button" className={ghost} aria-label={t('Ajouter un compte', 'Add an account')} onClick={() => setDlg({ kind: 'acc', acc: null })}><Icon name="plus" />{t('Compte', 'Account')}</button>
      </div>
      <Stagger className="space-y-5">
        {view.summary && <Audit summary={view.summary} now={day} />}
        <Headline t={totals} />
        <Section title={t('Valeur du portefeuille', 'Portfolio value')} meta={days.size ? t(`${days.size} jours de relevés`, `${days.size} days of readings`) : t('relevés quotidiens des cours', 'daily price readings')}>
          <ValueChart series={view.series} order={pf.accounts.map((a) => a.id).sort()} />
        </Section>
        <Section title={t('Comptes', 'Accounts')} meta={pf.accounts.length ? t(`${pf.accounts.length} enveloppes`, `${pf.accounts.length} wrappers`) : t('PEA, CTO, assurance vie, PER…', 'PEA, CTO, life insurance, PER…')}>
          <AccountCards accounts={pf.accounts} positions={pf.positions} series={view.series} total={totals.value} onEdit={(acc) => setDlg({ kind: 'acc', acc })} />
        </Section>
        <Section
          title={t('Positions', 'Positions')}
          meta={
            <span className="flex items-center gap-2">
              {held.length} {t('détenues', 'held')}
              <select aria-label={t('Regrouper les lignes', 'Group positions')} className="rounded-lg border border-border bg-surface px-2 py-1 text-xs text-fg" value={by} onChange={(e) => setBy(e.target.value as GroupBy)}>
                <option value="account">{t('Regrouper : compte', 'Group by: account')}</option>
                <option value="bucket">{t('Regrouper : groupe', 'Group by: group')}</option>
              </select>
              <select aria-label={t('Trier les lignes', 'Sort positions')} className="rounded-lg border border-border bg-surface px-2 py-1 text-xs text-fg" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                <option value="value">{t('Tri : valeur', 'Sort: value')}</option>
                <option value="gain">{t('Tri : plus-value %', 'Sort: gain %')}</option>
                <option value="name">{t('Tri : nom', 'Sort: name')}</option>
              </select>
            </span>
          }
        >
          <Positions positions={pf.positions} accounts={pf.accounts} instruments={view.instruments} now={day} sort={sort} by={by} reference={referenceAllocation(view.settings.profile)} onEdit={editInstr} />
        </Section>
        <Pistes instruments={view.instruments} positions={pf.positions} now={day} onEdit={editInstr} />
        <Ledger txs={pf.transactions} onEdit={(tx) => setDlg({ kind: 'tx', tx })} />
        <Card className="p-6">
          <details className={DETAILS}>
            <Summary className="text-lg text-fg">{t('Profil d’investisseur et sources (JSON)', 'Investor profile and sources (JSON)')}</Summary>
            <div className="mt-4">
              <SettingsForm settings={view.settings} onDone={done} />
            </div>
          </details>
        </Card>
      </Stagger>
      {dlg && (
        <Dialog title={DLG_TITLE[dlg.kind]} onClose={close} className="max-w-3xl">
          <div className="relative">
            <button type="button" aria-label={t('Fermer', 'Close')} onClick={close} className="btn absolute top-0 right-0 rounded-full p-1 text-muted hover:text-fg"><Icon name="x" /></button>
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
      <Title text={t('Mon', 'My')} accent={t('portefeuille', 'portfolio')} />
      <p role="alert">{t('Le runner n’est pas disponible pour cette session.', 'The runner is not available for this session.')}</p>
    </div>
  );
  return (
    <div className="space-y-6">
      <Title text={t('Mon', 'My')} accent={t('portefeuille', 'portfolio')} />
      {meFailed && <p role="alert">{t('Runner indisponible.', 'Runner unavailable.')}</p>}
      {error && !data && <p role="alert">{t(`Runner indisponible (${error}).`, `Runner unavailable (${error}).`)}</p>}
      {!data && !error && !meFailed && <Loading />}
      {data && <Body pf={data.pf} view={data.view} day={day} refresh={refresh} />}
    </div>
  );
}
