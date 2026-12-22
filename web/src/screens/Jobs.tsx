import { useCallback, useEffect, useRef, useState } from 'react';
import { ActionError, action, reloadForSignIn, type Me, type RunnerRun, type RunnerStatus } from '../api';
import { Loading } from '../Loading';
import { Stagger, Title } from '../motion-kit';
import { Confirm } from '../runner-kit';
import { KpiRow, Todo } from '../jobs/Attention';
import { JobCard, PairCard, type CardProps } from '../jobs/JobCard';
import { LogViewer } from '../jobs/Log';
import { dryWarning, jobMeta, latestRun, sections, type Item } from '../jobs/model';
import { DryRunsCard, DryViewer, OpenDryContext, type DryRef } from '../jobs/DryRuns';
import { RunsCard } from '../jobs/Runs';
import { t } from '../i18n';
import { ClaudeDialog, ClaudeTile, InstagramDialog, InstagramTile } from './RunnerAccounts';

const RUNNER = '/ui/runner';

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin' });
  if (res.status === 401) reloadForSignIn();
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

const jump = (id: string) => document.getElementById(id)?.scrollIntoView?.({ block: 'start' });

function Section({ title, items, status, runs, ...p }: CardProps & { title: string; items: Item[]; status: RunnerStatus; runs: RunnerRun[] | null }) {
  if (!items.length) return null;
  return (
    <section className="space-y-3">
      <h2 className="text-lg">{title} <span className="text-sm text-muted">· {items.length}</span></h2>
      <div className="grid gap-5 lg:grid-cols-2">
        {items.map((i) =>
          i.kind === 'pair' ? (
            <PairCard key={i.dry.id} dry={i.dry} apply={i.apply} dryRun={latestRun(runs, i.dry.id)} {...p} />
          ) : (
            <JobCard key={i.job.id} job={i.job} spend={status.spend30[i.job.id]} {...p} />
          ),
        )}
      </div>
    </section>
  );
}

export function JobsScreen({ me = null, meFailed = false, pollMs = 3000, clock = Date.now, tickMs = 60_000 }: { me?: Me | null; meFailed?: boolean; pollMs?: number; clock?: () => number; tickMs?: number }) {
  const wanted = me?.runner === true;
  const [fetched, setStatus] = useState<RunnerStatus | null>(null);
  const [runs, setRuns] = useState<RunnerRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  const [jobError, setJobError] = useState<{ id: string; message: string } | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [viewing, setViewing] = useState<DryRef | null>(null);
  const [logId, setLogId] = useState<string | null>(null);
  // Relative times tick about once a minute, whatever the polling does.
  const [now, setNow] = useState(clock);
  const clockRef = useRef(clock);
  clockRef.current = clock;
  useEffect(() => {
    const t = setInterval(() => setNow(clock()), tickMs);
    return () => clearInterval(t);
  }, [clock, tickMs]);
  // The Status page links straight to an account modal (#claude-account / #instagram-account); nothing opens by itself otherwise.
  const [openAcct, setOpenAcct] = useState<'claude' | 'instagram' | null>(() => {
    const h = window.location.hash;
    return h === '#claude-account' ? 'claude' : h === '#instagram-account' ? 'instagram' : null;
  });
  const closeAcct = (which: 'claude' | 'instagram') => {
    setOpenAcct((c) => (c === which ? null : c)); // a late answer from a dialog already closed must not close the other one
    if (window.location.hash === `#${which}-account`) window.history.replaceState(null, '', window.location.pathname + window.location.search);
  };

  // Only the newest request may write state: an older (slow) response is dropped.
  const seq = useRef(0);
  const failures = useRef(0);
  const refresh = useCallback(async (): Promise<boolean> => {
    const mine = ++seq.current;
    try {
      const [s, r] = await Promise.all([getJson<RunnerStatus>(`${RUNNER}/status.json`), getJson<{ runs: RunnerRun[] }>(`${RUNNER}/runs.json`)]);
      if (mine !== seq.current) return true;
      failures.current = 0;
      setNow(clockRef.current()); // fresh data must not be newer than the clock that dates it
      setStatus(s);
      setRuns(r.runs);
      setError(null);
      return true;
    } catch (e) {
      if (mine === seq.current) {
        failures.current++;
        setError((e as Error).message);
      }
      return false;
    }
  }, []);

  useEffect(() => {
    if (wanted) void refresh();
  }, [wanted, refresh]);

  // Shown running from the click on: the card moves, glows and spins at once, not when the runner answers.
  const status = fetched && starting ? { ...fetched, jobs: fetched.jobs.map((j) => (j.id === starting ? { ...j, running: true } : j)) } : fetched;
  // The card jumps within its section: keep it in view.
  useEffect(() => {
    if (!starting) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    document.getElementById(`job-${starting}`)?.scrollIntoView?.({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, [starting]);

  // Poll while any job runs; the interval disappears as soon as none does.
  const anyRunning = status?.jobs.some((j) => j.running) === true;
  // Chained timeout: the next poll is scheduled only once the previous one settled; errors back off to 30 s.
  useEffect(() => {
    if (!anyRunning) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await refresh();
      if (!live) return;
      const delay = Math.min(pollMs * 2 ** Math.min(failures.current, 10), Math.max(pollMs, 30_000));
      timer = setTimeout(() => void tick(), delay);
    };
    timer = setTimeout(() => void tick(), pollMs);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [anyRunning, pollMs, refresh]);

  // Deep links from the Status page.
  const ready = status !== null;
  useEffect(() => {
    if (ready && window.location.hash) document.getElementById(window.location.hash.slice(1))?.scrollIntoView?.();
  }, [ready]);

  const run = async (id: string) => {
    setConfirmId(null);
    setStarting(id);
    setJobError(null);
    try {
      await action(`${RUNNER}/jobs/${encodeURIComponent(id)}/run`);
    } catch (e) {
      // 409 answers {started:false}: the runner refused (already running).
      setJobError({ id, message: e instanceof ActionError && e.status === 409 ? t('Ce job est déjà en cours.', 'This job is already running.') : (e as Error).message });
    } finally {
      await refresh(); // first: clearing `starting` on the old status would flash the card back to idle
      setStarting(null);
    }
  };
  const request = (id: string) => (id.endsWith('-apply') ? setConfirmId(id) : void run(id));

  const jobs = sections(status?.jobs ?? []);
  const confirmJob = status?.jobs.find((j) => j.id === confirmId);
  const confirmTitle = confirmJob ? jobMeta(confirmJob).title : confirmId;
  const confirmDry = status?.jobs.find((j) => `${j.id}-apply` === confirmId);
  const confirmWarn = confirmDry ? dryWarning(confirmDry, now) : null;
  const cardProps = { busy: starting, error: jobError, now, onRun: request, onLog: setLogId };
  const logJob = status?.jobs.find((j) => j.id === logId);

  if (me && !wanted) return (
    <div className="space-y-6">
      <Title text={t('Jobs du', 'Runner')} accent={t('runner', 'jobs')} />
      <p role="alert">{t('Le runner n’est pas disponible pour cette session.', 'The runner is not available for this session.')}</p>
    </div>
  );
  return (
    <OpenDryContext.Provider value={setViewing}>
    <div className="space-y-6">
      <Title text={t('Jobs du', 'Runner')} accent={t('runner', 'jobs')} />
      {meFailed && <p role="alert">{t('Runner indisponible.', 'Runner unavailable.')}</p>}
      {error && !status && <p role="alert">{t(`Runner indisponible (${error}).`, `Runner unavailable (${error}).`)}</p>}
      {!status && !error && !meFailed && <Loading />}
      {status && (
        <Stagger className="space-y-6">
          <KpiRow status={status} now={now} />
          <Todo status={status} onJob={(id) => jump(`job-${id}`)} onAccount={(w) => setOpenAcct(w)} />
          <Section title={t('Planifiés', 'Scheduled')} items={jobs.planned} status={status} runs={runs} {...cardProps} />
          <Section title={t('Manuels', 'Manual')} items={jobs.manual} status={status} runs={runs} {...cardProps} />
          <DryRunsCard jobs={status.jobs} version={runs} />
          <RunsCard runs={runs} jobs={status.jobs} now={now} />
          <section className="space-y-3">
            <h2 className="text-lg">{t('Comptes', 'Accounts')}</h2>
            <div className="pop-in flex flex-wrap gap-4">
              <ClaudeTile claude={status.claude} onOpen={() => setOpenAcct('claude')} />
              <InstagramTile ig={status.instagram} onOpen={() => setOpenAcct('instagram')} />
            </div>
          </section>
        </Stagger>
      )}
      {status && openAcct === 'claude' && <ClaudeDialog claude={status.claude} onChange={() => void refresh()} onClose={() => closeAcct('claude')} />}
      {status && openAcct === 'instagram' && <InstagramDialog ig={status.instagram} onChange={() => void refresh()} onClose={() => closeAcct('instagram')} />}
      {viewing && <DryViewer file={viewing} onClose={() => setViewing(null)} />}
      {logJob && <LogViewer job={logJob} pollMs={pollMs} onClose={() => setLogId(null)} />}
      {confirmId && (
        <Confirm title={t(`Lancer ${confirmTitle} ?`, `Run ${confirmTitle}?`)} confirmLabel={t('Lancer', 'Run')} onCancel={() => setConfirmId(null)} onConfirm={() => void run(confirmId)}>
          {t('Ce job écrit dans le coffre les propositions issues de l’essai à blanc que vous avez relu. Les notes concernées seront créées ou modifiées.', 'This job writes to the vault the proposals from the dry run you reviewed. The notes concerned will be created or modified.')}
          {confirmWarn && <p className="mt-2 text-fg">{t('Attention : ', 'Warning: ')}{confirmWarn}</p>}
        </Confirm>
      )}
    </div>
    </OpenDryContext.Provider>
  );
}
