import { useEffect, useState } from 'react';
import { getJson, type RunnerLog } from '../api';
import { Loading } from '../Loading';
import { LOCALE, t } from '../i18n';
import { Dialog, when } from '../runner-kit';
import { ViewerHead } from './DryRuns';
import { jobMeta, type Job } from './model';

const LEVEL = { info: null, warn: { text: t('attention', 'warning'), cls: 'text-warn' }, error: { text: t('erreur', 'error'), cls: 'text-danger' } } as const;
const clock = (iso: string) => new Date(iso).toLocaleTimeString(LOCALE);

/**
 * The log of a job's current run, or of its last one: the runner's own lines, newest first, so what
 * the job is doing now is the first thing read. Fetched again every `pollMs` while the job runs.
 */
export function LogViewer({ job, pollMs = 3000, onClose }: { job: Job; pollMs?: number; onClose: () => void }) {
  const [log, setLog] = useState<RunnerLog | null>(null);
  const [error, setError] = useState<string | null>(null);
  // `job.running` restarts the loop: a run started or ended since the last answer needs one more read.
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const l = await getJson<RunnerLog>(`/ui/runner/jobs/${encodeURIComponent(job.id)}/log.json`);
        if (!live) return;
        setLog(l);
        setError(null);
        if (l.running) timer = setTimeout(() => void load(), pollMs);
      } catch (e) {
        if (live) setError((e as Error).message);
      }
    };
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [job.id, job.running, pollMs]);

  const title = t(`Journal : ${jobMeta(job).title}`, `Log: ${jobMeta(job).title}`);
  const sub = !log ? job.id : !log.startedAt ? job.id : t(`${log.running ? 'En cours' : 'Dernier passage'} · démarré ${when(log.startedAt)} · le plus récent en haut`, `${log.running ? 'Running' : 'Last run'} · started ${when(log.startedAt)} · newest first`);
  return (
    <Dialog title={title} onClose={onClose} className="max-w-3xl">
      <ViewerHead title={title} sub={sub} onClose={onClose} />
      {error && !log ? <p role="alert">{t(`Journal indisponible (${error}).`, `Log unavailable (${error}).`)}</p> : !log ? <Loading /> : log.lines.length === 0 ? (
        <p className="text-sm text-muted">{t('Aucun journal : ce job n’a pas tourné depuis le démarrage du runner.', 'No log: this job has not run since the runner started.')}</p>
      ) : (
        <ol className="space-y-1 font-mono text-xs">
          {log.lines.map((l, i) => {
            const level = LEVEL[l.level];
            return (
              <li key={`${l.ts}-${i}`} className="break-words">
                <span className="text-muted">{clock(l.ts)}</span>{' '}
                <span className={level?.cls}>{level && `${level.text}${t(' : ', ': ')}`}{l.msg}</span>
                {l.detail && <span className="text-muted"> · {l.detail}</span>}
              </li>
            );
          }).reverse()}
        </ol>
      )}
    </Dialog>
  );
}
