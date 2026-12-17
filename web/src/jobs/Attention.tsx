import type { RunnerStatus } from '../api';
import { Icon } from '../icons';
import { Card, Kpi } from '../motion-kit';
import { claudeTone, Dot } from '../runner-kit';
import { failing, jobMeta, kpis, untilText } from './model';

const go = 'btn inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border px-3 py-1 text-sm hover:text-accent';

export function igText(ig: RunnerStatus['instagram']) {
  return ig.ok ? 'Session valide' : ig.checkedAt ? 'Instagram déconnecté' : 'Instagram non vérifié';
}

export function KpiRow({ status, now }: { status: RunnerStatus; now: number }) {
  const k = kpis(status.jobs, now);
  const claude = claudeTone(status.claude);
  const okCount = Number(claude.tone === 'ok') + Number(status.instagram.ok);
  return (
    <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
      <Kpi label="Jobs en erreur"><span className={k.inError > 0 ? 'text-danger' : ''}>{k.inError}</span></Kpi>
      <Kpi label="Jobs en cours">
        <span className="inline-flex items-center gap-3">{k.running}{k.running > 0 && <Dot tone="warn" label="" live />}</span>
      </Kpi>
      <Kpi label="Prochain passage" note={k.next ? jobMeta(k.next.job).title : 'aucun job planifié'}>
        {k.next ? <span className="text-[0.75em]">{untilText(k.next.at, now)}</span> : '—'}
      </Kpi>
      <Kpi label="Comptes connectés" note={[claude.tone !== 'ok' && `Claude : ${claude.text}`, !status.instagram.ok && igText(status.instagram)].filter(Boolean).join(' · ') || undefined}>
        {okCount}/2
      </Kpi>
    </div>
  );
}

/** Only rendered when something needs action. */
export function Todo({ status, onJob, onAccount }: { status: RunnerStatus; onJob: (id: string) => void; onAccount: (which: 'claude' | 'instagram') => void }) {
  const bad = status.jobs.filter(failing);
  const claude = claudeTone(status.claude);
  const igBad = !status.instagram.ok;
  if (!bad.length && claude.tone === 'ok' && !igBad) return null;
  return (
    <Card className="border-danger! p-5 shadow-[0_0_28px_-10px_var(--color-danger)]">
      <div className="pop-in">
      <h2 className="flex items-center gap-2 text-lg"><Icon name="alert" size={18} className="text-danger" />À traiter</h2>
      <ul className="mt-3 divide-y divide-border">
        {bad.map((j) => (
          <li key={j.id} className="flex flex-wrap items-start justify-between gap-3 py-2 text-sm">
            <div className="min-w-0">
              <p className="font-medium">{jobMeta(j).title}{j.consecutiveFailures > 1 && <span className="text-danger"> ×{j.consecutiveFailures}</span>}</p>
              {j.lastResult?.message && <p className="text-xs break-words text-danger">{j.lastResult.message}</p>}
            </div>
            <button type="button" className={go} onClick={() => onJob(j.id)}>Voir le job<Icon name="arrowRight" size={14} /></button>
          </li>
        ))}
        {claude.tone !== 'ok' && (
          <li className="flex flex-wrap items-start justify-between gap-3 py-2 text-sm">
            <div className="min-w-0"><p className="font-medium">Compte Claude</p><p className="text-xs text-muted">{claude.text}</p></div>
            <button type="button" className={go} onClick={() => onAccount('claude')}><Icon name="refresh" size={14} />Reconnecter</button>
          </li>
        )}
        {igBad && (
          <li className="flex flex-wrap items-start justify-between gap-3 py-2 text-sm">
            <div className="min-w-0"><p className="font-medium">Compte Instagram</p><p className="text-xs text-muted">{igText(status.instagram)}</p></div>
            <button type="button" className={go} onClick={() => onAccount('instagram')}><Icon name="refresh" size={14} />Reconnecter</button>
          </li>
        )}
      </ul>
      </div>
    </Card>
  );
}
