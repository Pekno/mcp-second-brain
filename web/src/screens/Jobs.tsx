import { useCallback, useEffect, useRef, useState } from 'react';
import { ActionError, action, reloadForSignIn, safeHttpUrl, type Me, type RunnerRun, type RunnerStatus } from '../api';
import { Loading } from '../Loading';
import { Card, Stagger, Title } from '../motion-kit';
import { Confirm, Dot, jobState, minutes, nf, tokensText, when } from '../runner-kit';
import { ClaudeAccount, InstagramAccount } from './RunnerAccounts';

const RUNNER = '/ui/runner';

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin' });
  if (res.status === 401) reloadForSignIn();
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

type Job = RunnerStatus['jobs'][number];

function JobCard({ job, spend, busy, error, onRun }: { job: Job; spend: RunnerStatus['spend30'][string] | undefined; busy: boolean; error: string | null; onRun: () => void }) {
  const st = jobState(job);
  return (
    <Card className="space-y-3 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-medium">{job.id}</h3>
          {job.description && <p className="mt-0.5 text-sm text-muted">{job.description}</p>}
        </div>
        <button
          type="button"
          onClick={onRun}
          disabled={job.running || busy}
          aria-label={`Lancer ${job.id}`}
          className="shrink-0 rounded-full bg-accent px-4 py-1.5 text-sm text-accent-fg disabled:opacity-50"
        >
          {job.running ? 'En cours…' : 'Lancer'}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
        <Dot tone={st.tone} label={st.text} />
        <span className="text-muted">{job.manual ? 'manuel' : job.schedule}</span>
      </div>
      {st.tone === 'danger' && job.lastResult?.message && <p className="text-xs break-words text-danger">{job.lastResult.message}</p>}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
        <div><dt className="text-xs text-muted">Dernier passage</dt><dd>{when(job.lastRunAt)}</dd></div>
        <div><dt className="text-xs text-muted">Prochain</dt><dd>{job.manual ? '—' : when(job.nextRunAt)}</dd></div>
        <div><dt className="text-xs whitespace-nowrap text-muted">30 derniers jours</dt><dd>{spend ? `${nf.format(spend.runs)} passage${spend.runs > 1 ? 's' : ''} · ${minutes(spend.ms)}` : 'aucun passage'}</dd></div>
        <div><dt className="text-xs whitespace-nowrap text-muted">tokens · ≈ $</dt><dd>{spend ? `${tokensText(spend.tokensIn + spend.tokensOut)} · ${spend.costUsd.toFixed(2)}` : '—'}</dd></div>
      </dl>
    </Card>
  );
}

function NoteList({ notes }: { notes: string[] }) {
  return (
    <ul className="mt-1 space-y-0.5 text-xs text-muted">
      {notes.map((n) => {
        const href = safeHttpUrl(n);
        return (
          <li key={n} className="break-all">
            {href ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">{href}</a> : n}
          </li>
        );
      })}
    </ul>
  );
}

function RunsCard({ runs }: { runs: RunnerRun[] | null }) {
  return (
    <Card className="p-6">
      <h2 className="mb-3 text-lg">Derniers passages</h2>
      {runs === null ? (
        <Loading />
      ) : runs.length === 0 ? (
        <p className="text-sm text-muted">Aucun passage enregistré.</p>
      ) : (
        <ul className="divide-y divide-border">
          {runs.map((r) => (
            <li key={r.id} className="py-2 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                <span className="font-medium">
                  <Dot tone={r.ok ? 'ok' : 'danger'} label={r.job} />
                </span>
                <span className="text-xs text-muted">
                  {when(r.at)} · {nf.format(r.items)} élément{r.items > 1 ? 's' : ''} · {minutes(r.ms)} · {tokensText(r.tokensIn + r.tokensOut)} tokens · ≈ ${r.costUsd.toFixed(2)}
                </span>
              </div>
              {r.message && <p className={`mt-0.5 text-xs break-words ${r.ok ? 'text-muted' : 'text-danger'}`}>{r.message}</p>}
              {r.notes.length > 0 && <NoteList notes={r.notes} />}
              {r.notesTotal > r.notes.length && <p className="mt-0.5 text-xs text-muted">+{r.notesTotal - r.notes.length} autres</p>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function JobsScreen({ me = null, meFailed = false, pollMs = 3000 }: { me?: Me | null; meFailed?: boolean; pollMs?: number }) {
  const wanted = me?.runner === true;
  const [status, setStatus] = useState<RunnerStatus | null>(null);
  const [runs, setRuns] = useState<RunnerRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  const [jobError, setJobError] = useState<{ id: string; message: string } | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  // Only the newest request may write state: an older (slow) response is dropped.
  const seq = useRef(0);
  const failures = useRef(0);
  const refresh = useCallback(async (): Promise<boolean> => {
    const mine = ++seq.current;
    try {
      const [s, r] = await Promise.all([getJson<RunnerStatus>(`${RUNNER}/status.json`), getJson<{ runs: RunnerRun[] }>(`${RUNNER}/runs.json`)]);
      if (mine !== seq.current) return true;
      failures.current = 0;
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

  // Deep links from the Status page (#claude-account / #instagram-account).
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
      setJobError({ id, message: e instanceof ActionError && e.status === 409 ? 'Ce job est déjà en cours.' : (e as Error).message });
    } finally {
      setStarting(null);
      await refresh();
    }
  };
  const request = (id: string) => (id.endsWith('-apply') ? setConfirmId(id) : void run(id));

  if (me && !wanted) return (
    <div className="space-y-6">
      <Title text="Jobs du" accent="runner" />
      <p role="alert">Le runner n’est pas disponible pour cette session.</p>
    </div>
  );
  return (
    <div className="space-y-6">
      <Title text="Jobs du" accent="runner" />
      {meFailed && <p role="alert">Runner indisponible.</p>}
      {error && !status && <p role="alert">Runner indisponible ({error}).</p>}
      {!status && !error && !meFailed && <Loading />}
      {status && (
        <Stagger className="space-y-5">
          <div className="grid gap-5 lg:grid-cols-2">
            {status.jobs.map((j) => (
              <JobCard
                key={j.id}
                job={j}
                spend={status.spend30[j.id]}
                busy={starting === j.id}
                error={jobError?.id === j.id ? jobError.message : null}
                onRun={() => request(j.id)}
              />
            ))}
          </div>
          <RunsCard runs={runs} />
          <div className="grid gap-5 lg:grid-cols-2">
            <ClaudeAccount claude={status.claude} onChange={() => void refresh()} />
            <InstagramAccount ig={status.instagram} onChange={() => void refresh()} />
          </div>
        </Stagger>
      )}
      {confirmId && (
        <Confirm title={`Lancer ${confirmId} ?`} confirmLabel="Lancer" onCancel={() => setConfirmId(null)} onConfirm={() => void run(confirmId)}>
          Ce job écrit dans le coffre les propositions issues du dry run que vous avez relu. Les notes concernées seront créées ou modifiées.
        </Confirm>
      )}
    </div>
  );
}
