import type { ReactNode } from 'react';
import type { RunnerStatus } from '../api';
import { Icon } from '../icons';
import { Card, Kpi } from '../motion-kit';
import { claudeTone, Dot } from '../runner-kit';
import { t } from '../i18n';
import { failing, jobMeta, kpis, untilText } from './model';

const go = 'inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border px-3 py-1 text-sm hover:text-accent';

export function igText(ig: RunnerStatus['instagram']) {
  return ig.ok ? t('Session valide', 'Valid session') : ig.checkedAt ? t('Instagram déconnecté', 'Instagram disconnected') : t('Instagram non vérifié', 'Instagram not checked');
}

export function KpiRow({ status, now }: { status: RunnerStatus; now: number }) {
  const k = kpis(status.jobs, now);
  const claude = claudeTone(status.claude);
  const okCount = Number(claude.tone === 'ok') + Number(status.instagram.ok);
  return (
    <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
      <Kpi label={t('Jobs en erreur', 'Failed jobs')}><span className={k.inError > 0 ? 'text-danger' : ''}>{k.inError}</span></Kpi>
      <Kpi label={t('Jobs en cours', 'Running jobs')}>
        <span className="inline-flex items-center gap-3">{k.running}{k.running > 0 && <Dot tone="warn" label="" live />}</span>
      </Kpi>
      <Kpi label={t('Prochain passage', 'Next run')} note={k.next ? jobMeta(k.next.job).title : t('aucun job planifié', 'no scheduled job')}>
        {k.next ? <span className="text-[0.75em]">{untilText(k.next.at, now)}</span> : '—'}
      </Kpi>
      <Kpi label={t('Comptes connectés', 'Connected accounts')} note={[claude.tone !== 'ok' && `Claude${t(' : ', ': ')}${claude.text}`, !status.instagram.ok && igText(status.instagram)].filter(Boolean).join(' · ') || undefined}>
        {okCount}/2
      </Kpi>
    </div>
  );
}

/** The whole row is the button: the action pill only shows where it leads. */
function Row({ title, text, danger = false, action, onClick }: { title: ReactNode; text?: string | null; danger?: boolean; action: ReactNode; onClick: () => void }) {
  return (
    <li>
      <button type="button" onClick={onClick} className="btn group -mx-2 flex w-[calc(100%+1rem)] flex-wrap items-start justify-between gap-3 rounded-lg px-2 py-2 text-left text-sm transition-colors hover:bg-surface-2">
        <span className="min-w-0">
          <span className="block font-medium">{title}</span>
          {text && <span className={`block text-xs break-words ${danger ? 'text-danger' : 'text-muted'}`}>{text}</span>}
        </span>
        <span className={`${go} group-hover:text-accent`}>{action}</span>
      </button>
    </li>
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
      <h2 className="flex items-center gap-2 text-lg"><Icon name="alert" size={18} className="text-danger" />{t('À traiter', 'To do')}</h2>
      <ul className="mt-3 divide-y divide-border">
        {bad.map((j) => (
          <Row key={j.id} onClick={() => onJob(j.id)} title={<>{jobMeta(j).title}{j.consecutiveFailures > 1 && <span className="text-danger"> ×{j.consecutiveFailures}</span>}</>} text={j.lastResult?.message} danger action={<>{t('Voir le job', 'View job')}<Icon name="arrowRight" size={14} /></>} />
        ))}
        {claude.tone !== 'ok' && <Row onClick={() => onAccount('claude')} title={t('Compte Claude', 'Claude account')} text={claude.text} action={<><Icon name="refresh" size={14} />{t('Reconnecter', 'Reconnect')}</>} />}
        {igBad && <Row onClick={() => onAccount('instagram')} title={t('Compte Instagram', 'Instagram account')} text={igText(status.instagram)} action={<><Icon name="refresh" size={14} />{t('Reconnecter', 'Reconnect')}</>} />}
      </ul>
      </div>
    </Card>
  );
}
