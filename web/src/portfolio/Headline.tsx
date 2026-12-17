import { Card, CountUp, Kpi } from '../motion-kit';
import { eur0, pct, shortDate, signedEur0, type Totals } from '../portfolio-kit';

const big = 'text-4xl';

/** Four headline figures, same look as the Status row. The gain carries its sign and percent in words, not only colour. */
export function Headline({ t }: { t: Totals }) {
  const tone = t.gain === null ? '' : t.gain >= 0 ? 'text-ok' : 'text-danger';
  return (
    <>
      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="relative p-5">
          <span aria-hidden className="pointer-events-none absolute inset-0 rounded-[inherit]" style={{ background: 'radial-gradient(circle at 100% 0%, color-mix(in oklab, var(--color-accent) 22%, transparent), transparent 60%)' }} />
          <p className="relative text-sm text-muted">Valeur totale</p>
          <div className="big-number relative whitespace-nowrap"><CountUp className={big} value={t.value} format={eur0} /></div>
        </Card>
        <Kpi label="Versé net" note="achats − ventes, tous comptes">{t.invested === null ? <span className={big}>—</span> : <CountUp className={big} value={t.invested} format={eur0} />}</Kpi>
        <Kpi label="Plus-value latente" note={t.gainPct === null ? undefined : `${pct(t.gainPct)} du versé net`}>
          {t.gain === null ? <span className={big}>—</span> : <CountUp className={`${big} ${tone}`} value={t.gain} format={signedEur0} />}
        </Kpi>
        <Kpi label="Cours au" note={t.asOf === null ? 'aucun cours de marché (dernière opération ou absent)' : t.degraded > 0 ? `${t.degraded} ligne${t.degraded > 1 ? 's' : ''} sans cours à jour (ancien, dernière opération ou absent)` : 'tous les cours sont récents'}>
          <span className={big}>{t.asOf ? shortDate(t.asOf, true) : '—'}</span>
        </Kpi>
      </div>
      {t.loose && (
        <p className="text-xs text-muted">
          Hors comptes : {t.loose.lines} ligne{t.loose.lines > 1 ? 's' : ''} détenue{t.loose.lines > 1 ? 's' : ''} sans compte ({eur0(t.loose.value)}) ne {t.loose.lines > 1 ? 'sont' : 'est'} pas comptée{t.loose.lines > 1 ? 's' : ''} dans ces chiffres.
        </p>
      )}
    </>
  );
}
