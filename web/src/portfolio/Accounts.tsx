import { CountUp } from '../motion-kit';
import { t } from '../i18n';
import { Icon } from '../icons';
import { eur, share, shortDate, signedEur, type PfAccount, type PfPosition, type PfView } from '../portfolio-kit';
import { Badge, Bar, Empty, Pnl, Spark, EditButton } from './ui';

/** Change of latent gain (value − invested) between the account's last two priced days. */
function gainChange(series: PfView['series'], id: string): { d: number; since: string } | null {
  const s = series.find((x) => x.id === id);
  const prev = s?.points[s.points.length - 2];
  const last = s?.points[s.points.length - 1];
  if (!s || !prev || !last) return null;
  const inv = new Map(s.invested.map((p) => [p.date, p.total]));
  const d = last.total - (inv.get(last.date) ?? 0) - (prev.total - (inv.get(prev.date) ?? 0));
  return d === 0 ? null : { d, since: prev.date };
}

export function AccountCards({ accounts, positions, series, total, onEdit }: { accounts: PfAccount[]; positions: PfPosition[]; series: PfView['series']; total: number; onEdit: (a: PfAccount) => void }) {
  if (accounts.length === 0) return <Empty>{t('Aucun compte. Les instruments fonctionnent sans ; créez-en pour suivre la valeur et le versé par enveloppe.', 'No accounts. Instruments work without one; create some to track value and contributions per wrapper.')}</Empty>;
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {[...accounts].sort((a, b) => b.value - a.value).map((a) => {
        const lines = positions.filter((p) => p.account === a.id && p.detenu).length;
        const ch = gainChange(series, a.id);
        const spark = (series.find((s) => s.id === a.id)?.points ?? []).slice(-30).map((p) => p.total);
        const weight = total > 0 ? (a.value / total) * 100 : 0;
        return (
          <li key={a.id} className="flex flex-col gap-2 rounded-xl border border-transparent bg-surface-2 p-4 transition-[border-color,box-shadow] duration-200 ease-out hover:border-accent/40 hover:shadow-lg">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="font-medium">{a.label}</p>
                <p className="text-xs text-muted">{a.kind ? a.kind.toUpperCase() : t('Sans type', 'No type')} · {t(`${lines} ligne${lines > 1 ? 's' : ''}`, `${lines} position${lines > 1 ? 's' : ''}`)}</p>
              </div>
              <EditButton label={t(`Modifier le compte ${a.label}`, `Edit account ${a.label}`)} onClick={() => onEdit(a)} />
            </div>
            {a.managed && (
              <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted" title={t('Gestion pilotée : le contrat est géré par le prestataire, l’audit ne propose pas d’arbitrages ligne par ligne que vous ne pouvez pas exécuter.', 'Managed account: the contract is run by the provider, so the audit does not suggest position-by-position trades you cannot execute.')}>
                <Badge tone="text-accent-2">{t('Gestion pilotée', 'Managed')}</Badge> {t('pas d’arbitrage ligne par ligne', 'no position-by-position trades')}
              </p>
            )}
            <p className="text-2xl font-light"><CountUp value={a.value} format={eur} /></p>
            <div>
              <Bar value={weight} />
              <p className="mt-1 text-xs text-muted tabular-nums">{share(weight)} {t('du total', 'of total')}</p>
            </div>
            <p className="text-sm tabular-nums">
              <Pnl pnl={a.pnl} pct={a.pnl_pct} />
              {a.invested ? <span className="text-xs text-muted"> · {t('versé net', 'net contributions')} {eur(a.invested)}</span> : null}
            </p>
            {ch && <p className="text-xs text-muted tabular-nums"><Icon name={ch.d > 0 ? 'arrowUpRight' : 'arrowDownRight'} size={12} className="mr-0.5" />{t('Gain', 'Gain')} {signedEur(ch.d)} {t('depuis le', 'since')} {shortDate(ch.since)}</p>}
            <div className="mt-auto pt-1"><Spark values={spark} /></div>
          </li>
        );
      })}
    </ul>
  );
}
