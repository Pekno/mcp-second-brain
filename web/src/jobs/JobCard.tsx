import { useState, type ReactNode } from 'react';
import { safeHttpUrl, type RunnerRun } from '../api';
import { Icon } from '../icons';
import { Card } from '../motion-kit';
import { Dot, jobState, when } from '../runner-kit';
import { t } from '../i18n';
import { DryFolderViewer, dryDirOf, dryRef, useOpenDry } from './DryRuns';
import { costLine, dryWarning, failing, jobMeta, relTime, scheduleText, type Job, type Spend } from './model';

export function NoteList({ notes }: { notes: string[] }) {
  const openDry = useOpenDry();
  return (
    <ul className="mt-1 space-y-0.5 text-xs text-muted">
      {notes.map((n, i) => {
        const href = safeHttpUrl(n);
        const ref = dryRef(n);
        return (
          <li key={i} className="break-all">
            {ref ? <button type="button" onClick={() => openDry(ref)} className="text-accent hover:underline">{n}</button> : href ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">{href}</a> : n}
          </li>
        );
      })}
    </ul>
  );
}

/** Relative time first, the absolute date and time next to it. */
export function At({ iso, now }: { iso: string | null; now: number }) {
  if (!iso) return <>—</>;
  return <>{relTime(iso, now)} <span className="text-muted">· {when(iso)}</span></>;
}

/** The run button, and next to it the button that opens the log of the job's current or last run. */
function RunButton({ job, title, busy, label, onRun, onLog }: { job: Job; title: string; busy: boolean; label: string; onRun: () => void; onLog: () => void }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-2">
      <button type="button" onClick={onLog} aria-label={t(`Voir le journal (${title})`, `View log (${title})`)} title={t('Journal', 'Log')} className="btn grid h-8 w-8 place-items-center rounded-full border border-border text-muted hover:text-accent">
        <Icon name="scrollText" size={15} />
      </button>
      <button
        type="button"
        onClick={onRun}
        disabled={job.running || busy}
        aria-label={`${job.running ? t('En cours…', 'Running…') : label}${t(' : ', ': ')}${title}`}
        className="btn inline-flex shrink-0 items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-sm text-accent-fg"
      >
        {job.running ? <Icon name="loader" size={14} className="animate-spin motion-reduce:animate-none" /> : <Icon name={label === t('Appliquer', 'Apply') ? 'check' : 'play'} size={14} />}
        {job.running ? t('En cours…', 'Running…') : label}
      </button>
    </span>
  );
}

/** What a running job is doing: the last line it logged. */
const Activity = ({ job }: { job: Job }) => (job.running && job.activity ? <p className="font-mono text-[11px] break-words text-muted">{job.activity}</p> : null);

/** Announces a run starting or ending to screen readers; always mounted so the change is spoken. */
function Live({ jobs }: { jobs: Job[] }) {
  const on = jobs.filter((j) => j.running).map((j) => jobMeta(j).title);
  return <p aria-live="polite" className="sr-only">{on.length ? t(`${on.join(', ')} : en cours`, `${on.join(', ')}: running`) : ''}</p>;
}

const RUNNING = 'border-accent/60! shadow-[0_0_28px_-10px_var(--color-accent)]';

const Err = ({ message }: { message: string | null }) => (message ? <p role="alert" className="pop-in text-sm text-danger">{message}</p> : null);

export interface CardProps { busy: string | null; error: { id: string; message: string } | null; now: number; onRun: (id: string) => void; onLog: (id: string) => void }

export function JobCard({ job, spend, ...p }: CardProps & { job: Job; spend: Spend | undefined }) {
  const st = jobState(job);
  const meta = jobMeta(job);
  const bad = failing(job);
  const cost = costLine(spend);
  return (
    <Card className={`relative overflow-hidden p-5 transition-[border-color,box-shadow] duration-200 ease-out ${bad ? 'border-danger! shadow-[0_0_28px_-10px_var(--color-danger)]' : job.running ? RUNNING : 'hover:border-accent/40 hover:shadow-lg'}`}>
      {job.running && <div aria-hidden className="absolute inset-x-0 top-0 h-0.5 animate-[shimmer_1.4s_linear_infinite] bg-[linear-gradient(90deg,transparent,var(--color-accent),transparent)] bg-[length:200%_100%] motion-reduce:animate-none" />}
      <div id={`job-${job.id}`} className="scroll-mt-8 space-y-3">
        <div className="flex items-center gap-3">
          <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-surface-2 ${bad ? 'text-danger' : 'text-accent'}`}>
            <Icon name={bad ? 'alert' : meta.icon} size={18} />
          </span>
          <h3 className="min-w-0 flex-1 font-medium">{meta.title}</h3>
          <RunButton job={job} title={meta.title} busy={p.busy === job.id} label={t('Lancer', 'Run')} onRun={() => p.onRun(job.id)} onLog={() => p.onLog(job.id)} />
        </div>
        <div>
          {meta.text && <p className="text-sm text-muted">{meta.text}</p>}
          <p className="mt-0.5 font-mono text-[11px] text-muted">{job.id}</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
          <Dot tone={st.tone} label={st.text} live={job.running} />
          <span className="text-sm text-muted">{job.manual ? t('Manuel', 'Manual') : scheduleText(job.schedule)}</span>
        </div>
        <Activity job={job} />
        {bad && job.lastResult?.message && <p className="text-sm break-words text-danger">{job.lastResult.message}</p>}
        <Err message={p.error?.id === job.id ? p.error.message : null} />
        <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
          <div><dt className="text-xs text-muted">{t('Dernier passage', 'Last run')}</dt><dd><At iso={job.lastRunAt} now={p.now} /></dd></div>
          {!job.manual && <div><dt className="text-xs text-muted">{t('Prochain', 'Next')}</dt><dd><At iso={job.nextRunAt} now={p.now} /></dd></div>}
        </dl>
        {cost && <p className="text-xs text-muted">{cost}</p>}
        <Live jobs={[job]} />
      </div>
    </Card>
  );
}

function Step({ n, title, done = false, last = false, children }: { n: number; title: string; done?: boolean; last?: boolean; children: ReactNode }) {
  return (
    <li data-done={done || undefined} className={`relative flex flex-col gap-2 rounded-xl bg-surface-2 p-4 text-sm ${last ? '' : 'md:after:absolute md:after:top-7 md:after:-right-3 md:after:h-px md:after:w-3 md:after:bg-fg/25'}`}>
      <div className="flex items-center gap-2">
        <span aria-hidden className={`grid h-6 w-6 place-items-center rounded-full border text-xs ${done ? 'border-ok text-ok' : 'border-fg/25'}`}>
          {done ? <Icon name="check" size={14} /> : n}
        </span>
        <h4 className="font-medium"><span className="sr-only">{t(`Étape ${n} :`, `Step ${n}:`)}</span> {title}{done && <> <span className="sr-only">{t('(terminée)', '(done)')}</span></>}</h4>
      </div>
      {children}
    </li>
  );
}

const Result = ({ job, now }: { job: Job; now: number }) => {
  const st = jobState(job);
  return (
    <>
      <Dot tone={st.tone} label={st.text} live={job.running} />
      <Activity job={job} />
      <p><span className="text-xs text-muted">{t('Dernier passage · ', 'Last run · ')}</span><At iso={job.lastRunAt} now={now} /></p>
      {job.lastResult?.message && <p className={`text-xs break-words ${failing(job) ? 'text-danger' : 'text-muted'}`}>{job.lastResult.message}</p>}
    </>
  );
};

/** `X` and `X-apply` as one card: dry run, read the proposals, apply. */
export function PairCard({ dry, apply, dryRun, ...p }: CardProps & { dry: Job; apply: Job; dryRun: RunnerRun | undefined }) {
  const meta = jobMeta(dry);
  const bad = failing(dry) || failing(apply);
  const warn = dryWarning(dry, p.now);
  const dryDone = dry.lastResult?.ok === true && warn === null && !dry.running;
  const applyDone = apply.lastResult?.ok === true && !apply.running && !!apply.lastRunAt && !!dry.lastRunAt && Date.parse(apply.lastRunAt) > Date.parse(dry.lastRunAt);
  const extra = dryRun ? dryRun.notesTotal - dryRun.notes.length : 0;
  const dir = dryDirOf(dry.id);
  const [reading, setReading] = useState(false);
  return (
    <Card className={`relative overflow-hidden p-5 transition-[border-color,box-shadow] duration-200 ease-out lg:col-span-2 ${bad ? 'border-danger! shadow-[0_0_28px_-10px_var(--color-danger)]' : dry.running || apply.running ? RUNNING : 'hover:border-accent/40 hover:shadow-lg'}`}>
      {(dry.running || apply.running) && <div aria-hidden className="absolute inset-x-0 top-0 h-0.5 animate-[shimmer_1.4s_linear_infinite] bg-[linear-gradient(90deg,transparent,var(--color-accent),transparent)] bg-[length:200%_100%] motion-reduce:animate-none" />}
      <div id={`job-${dry.id}`} className="scroll-mt-8 space-y-4">
        <div className="flex items-start gap-3">
          <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-surface-2 ${bad ? 'text-danger' : 'text-accent'}`}>
            <Icon name={bad ? 'alert' : meta.icon} size={18} />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="font-medium">{meta.title}</h3>
            <p className="mt-0.5 text-sm text-muted">{jobMeta(dry).text}</p>
            <p className="mt-0.5 font-mono text-[11px] text-muted">{dry.id} <Icon name="arrowRight" size={11} className="mx-0.5" /> {apply.id}</p>
          </div>
        </div>
        {warn && (
          <p className="pop-in flex items-start gap-2 rounded-xl border border-warn px-3 py-2 text-sm">
            <Icon name="alert" size={16} className="mt-0.5 text-warn" />
            <span>{warn}</span>
          </p>
        )}
        <ol className="grid gap-3 md:grid-cols-3">
          <Step n={1} title={t('Essai à blanc', 'Dry run')} done={dryDone}>
            <Result job={dry} now={p.now} />
            {dryRun && dryRun.notes.length > 0 && <NoteList notes={dryRun.notes} />}
            {extra > 0 && <p className="text-xs text-muted">{t(`+${extra} autres`, `+${extra} more`)}</p>}
            <Err message={p.error?.id === dry.id ? p.error.message : null} />
            <div className="mt-auto pt-1"><RunButton job={dry} title={meta.title} busy={p.busy === dry.id} label={t('Lancer l’essai', 'Run the dry run')} onRun={() => p.onRun(dry.id)} onLog={() => p.onLog(dry.id)} /></div>
          </Step>
          <Step n={2} title={t('Relire', 'Review')}>
            <p className="text-muted">{t('Relisez les propositions de l’essai avant d’appliquer.', 'Review the dry run’s proposals before applying.')}</p>
            {dir && <div className="mt-auto pt-1"><button type="button" onClick={() => setReading(true)} className="btn inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border px-4 py-1.5 text-sm hover:text-accent"><Icon name="eye" size={14} />{t('Lire les propositions', 'Read the proposals')}</button></div>}
            {reading && dir && <DryFolderViewer dir={dir} onClose={() => setReading(false)} />}
          </Step>
          <Step n={3} title={t('Appliquer', 'Apply')} done={applyDone} last>
            <div id={`job-${apply.id}`} className="scroll-mt-8 space-y-2"><Result job={apply} now={p.now} /></div>
            <Err message={p.error?.id === apply.id ? p.error.message : null} />
            <div className="mt-auto pt-1"><RunButton job={apply} title={meta.title} busy={p.busy === apply.id} label={t('Appliquer', 'Apply')} onRun={() => p.onRun(apply.id)} onLog={() => p.onLog(apply.id)} /></div>
          </Step>
        </ol>
        <Live jobs={[dry, apply]} />
      </div>
    </Card>
  );
}
