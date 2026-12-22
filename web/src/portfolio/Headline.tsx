import { Card, CountUp, Kpi } from '../motion-kit';
import { t } from '../i18n';
import { eur0, pct, shortDate, signedEur0, type Totals } from '../portfolio-kit';

const big = 'text-4xl';

/** Four headline figures, same look as the Status row. The gain carries its sign and percent in words, not only colour. */
export function Headline({ t: tot }: { t: Totals }) {
  const tone = tot.gain === null ? '' : tot.gain >= 0 ? 'text-ok' : 'text-danger';
  return (
    <>
      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="relative p-5">
          <span aria-hidden className="pointer-events-none absolute inset-0 rounded-[inherit]" style={{ background: 'radial-gradient(circle at 100% 0%, color-mix(in oklab, var(--color-accent) 22%, transparent), transparent 60%)' }} />
          <p className="relative text-sm text-muted">{t('Valeur totale', 'Total value')}</p>
          <div className="big-number relative whitespace-nowrap"><CountUp className={big} value={tot.value} format={eur0} /></div>
        </Card>
        <Kpi label={t('Versé net', 'Net contributions')} note={t('achats − ventes, tous comptes', 'purchases − sales, all accounts')}>{tot.invested === null ? <span className={big}>—</span> : <CountUp className={big} value={tot.invested} format={eur0} />}</Kpi>
        <Kpi label={t('Plus-value latente', 'Unrealised gain')} note={tot.gainPct === null ? undefined : t(`${pct(tot.gainPct)} du versé net`, `${pct(tot.gainPct)} of net contributions`)}>
          {tot.gain === null ? <span className={big}>—</span> : <CountUp className={`${big} ${tone}`} value={tot.gain} format={signedEur0} />}
        </Kpi>
        <Kpi label={t('Cours au', 'Prices as of')} note={tot.asOf === null ? t('aucun cours de marché (dernière opération ou absent)', 'no market price (last transaction or missing)') : tot.degraded > 0 ? t(`${tot.degraded} ligne${tot.degraded > 1 ? 's' : ''} sans cours à jour (ancien, dernière opération ou absent)`, `${tot.degraded} position${tot.degraded > 1 ? 's' : ''} without an up-to-date price (old, last transaction or missing)`) : t('tous les cours sont récents', 'all prices are recent')}>
          <span className={big}>{tot.asOf ? shortDate(tot.asOf, true) : '—'}</span>
        </Kpi>
      </div>
      {tot.loose && (
        <p className="text-xs text-muted">
          {t(`Hors comptes : ${tot.loose.lines} ligne${tot.loose.lines > 1 ? 's' : ''} détenue${tot.loose.lines > 1 ? 's' : ''} sans compte (${eur0(tot.loose.value)}) ne ${tot.loose.lines > 1 ? 'sont' : 'est'} pas comptée${tot.loose.lines > 1 ? 's' : ''} dans ces chiffres.`, `Outside accounts: ${tot.loose.lines} held position${tot.loose.lines > 1 ? 's' : ''} with no account (${eur0(tot.loose.value)}) ${tot.loose.lines > 1 ? 'are' : 'is'} not counted in these figures.`)}
        </p>
      )}
    </>
  );
}
