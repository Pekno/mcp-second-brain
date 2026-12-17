import { useState } from 'react';
import type { RunnerRun } from '../api';
import { Icon } from '../icons';
import { Loading } from '../Loading';
import { Card } from '../motion-kit';
import { Dot, minutes, nf, tokensText } from '../runner-kit';
import { At, NoteList } from './JobCard';
import { jobTitle, type Job } from './model';

const PAGE = 15;

export function RunsCard({ runs, jobs, now }: { runs: RunnerRun[] | null; jobs: Job[]; now: number }) {
  const [filter, setFilter] = useState('');
  const [all, setAll] = useState(false);
  const ids = [...new Set((runs ?? []).map((r) => r.job))];
  const sel = ids.includes(filter) ? filter : ''; // a job that left the list falls back to all
  const rows = (runs ?? []).filter((r) => !sel || r.job === sel);
  const shown = all ? rows : rows.slice(0, PAGE);
  return (
    <Card className="p-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg">Derniers passages</h2>
        {runs && runs.length > 0 && (
          <label className="flex items-center gap-2 text-sm text-muted">
            Job
            <select
              value={sel}
              onChange={(e) => { setFilter(e.target.value); setAll(false); }}
              className="rounded-lg border border-border bg-surface px-2 py-1 text-sm text-fg"
            >
              <option value="">Tous les jobs</option>
              {ids.map((id) => <option key={id} value={id}>{jobTitle(id, jobs)}</option>)}
            </select>
          </label>
        )}
      </div>
      {runs === null ? (
        <Loading />
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted">Aucun passage enregistré.</p>
      ) : (
        <>
          <ul className="divide-y divide-border">
            {shown.map((r, i) => (
              <li key={r.id} className={`-mx-2 rounded-lg px-2 py-2 text-sm hover:bg-surface-2/60 ${i >= PAGE ? 'pop-in' : 'transition-colors duration-150'}`}>{/* one transition per element: pop-in sets its own */}
                <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                  <span className="flex flex-wrap items-baseline gap-x-3">
                    <Dot tone={r.ok ? 'ok' : 'danger'} label={r.ok ? 'ok' : 'erreur'} />
                    <span className="font-medium">{jobTitle(r.job, jobs)}</span>
                  </span>
                  <span className="text-xs text-muted">
                    <At iso={r.at} now={now} /> · {nf.format(r.items)} élément{r.items > 1 ? 's' : ''} · {minutes(r.ms)}
                    {r.tokensIn + r.tokensOut > 0 && ` · ${tokensText(r.tokensIn + r.tokensOut)} tokens`}
                    {r.costUsd > 0 && ` · ≈ $${r.costUsd.toFixed(2)}`}
                  </span>
                </div>
                {r.message && <p className={`mt-0.5 text-xs break-words ${r.ok ? 'text-muted' : 'text-danger'}`}>{r.message}</p>}
                {r.notes.length > 0 && <NoteList notes={r.notes} />}
                {r.notesTotal > r.notes.length && <p className="mt-0.5 text-xs text-muted">+{r.notesTotal - r.notes.length} autres</p>}
              </li>
            ))}
          </ul>
          {!all && rows.length > PAGE && (
            <button type="button" onClick={() => setAll(true)} className="btn mt-3 inline-flex items-center gap-1.5 rounded-full border border-border px-4 py-1.5 text-sm hover:text-accent">
              <Icon name="chevronRight" size={14} className="rotate-90" />Afficher les {rows.length} passages
            </button>
          )}
        </>
      )}
    </Card>
  );
}
