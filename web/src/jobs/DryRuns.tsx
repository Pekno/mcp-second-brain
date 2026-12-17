import { createContext, useContext, useEffect, useState } from 'react';
import { getJson, type RunnerRun } from '../api';
import { renderInline } from '../inline-md';
import { Loading } from '../Loading';
import { Card } from '../motion-kit';
import { Dialog, when } from '../runner-kit';
import type { Job } from './model';

/** Folders the runner lets us read (its own allowlist), with the job each one belongs to. */
const DIRS: Record<string, string> = {
  'persona-review-dry': 'Revue des personas',
  'consolidate-dry': 'Consolidation de la mémoire',
  'veille-link-dry': 'Liens de veille',
};
export interface DryRef { dir: string; name: string }
interface DryList { dirs: Array<{ dir: string; files: Array<{ name: string; size: number; mtime: string }> }> }
interface DryFile { name: string; mtime: string; text: string; truncated: boolean }

/** A run note like `persona-review-dry/finance.md` → the file it names, else null. */
export function dryRef(note: string): DryRef | null {
  const m = /^([^/]+)\/([^/]+\.md)$/.exec(note);
  return m && m[1]! in DIRS ? { dir: m[1]!, name: m[2]! } : null;
}

export const OpenDryContext = createContext<(r: DryRef) => void>(() => {});
export const useOpenDry = () => useContext(OpenDryContext);

const url = (r: DryRef) => `/ui/runner/dry-runs/${encodeURIComponent(r.dir)}/${encodeURIComponent(r.name)}`;

/** Markdown as read-only text: headings and inline marks only, React elements throughout (no HTML from the file). */
function Markdown({ text }: { text: string }) {
  return (
    <div className="space-y-1 text-sm break-words">
      {text.split('\n').map((line, i) => {
        const h = /^#{1,6}\s+(.*)$/.exec(line);
        if (h) return <p key={i} className="mt-3 font-semibold">{renderInline(h[1]!, `${i}-`)}</p>;
        return line.trim() ? <p key={i} className="whitespace-pre-wrap">{renderInline(line, `${i}-`)}</p> : null;
      })}
    </div>
  );
}

export function DryViewer({ file, onClose }: { file: DryRef; onClose: () => void }) {
  const [doc, setDoc] = useState<DryFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    getJson<DryFile>(url(file)).then((d) => live && setDoc(d), (e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [file]);
  return (
    <Dialog title={`${DIRS[file.dir] ?? file.dir} : ${file.name}`} onClose={onClose} className="max-w-3xl">
      <div className="mb-3 flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg">{DIRS[file.dir] ?? file.dir}</h2>
          <p className="text-xs text-muted break-all">{file.name}{doc && ` · ${when(doc.mtime)}`}</p>
        </div>
        <button type="button" onClick={onClose} className="btn rounded-full border border-border px-3 py-1 text-sm hover:text-accent">Fermer</button>
      </div>
      {error ? <p role="alert">Lecture impossible ({error}).</p> : !doc ? <Loading /> : (
        <>
          <Markdown text={doc.text} />
          {doc.truncated && <p className="mt-3 text-xs text-muted">Fichier tronqué : seul le début est affiché.</p>}
        </>
      )}
    </Dialog>
  );
}

/** `version` (the runs list) changes whenever a job finished, so a new dry run shows up without a reload. */
export function DryRunsCard({ jobs, version }: { jobs: Job[]; version: RunnerRun[] | null }) {
  const open = useOpenDry();
  const [list, setList] = useState<DryList | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    getJson<DryList>('/ui/runner/dry-runs.json').then((d) => live && (setList(d), setError(null)), (e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [version, jobs.length]);
  const groups = (list?.dirs ?? []).filter((d) => d.files.length > 0);
  return (
    <Card className="p-6">
      <h2 className="mb-3 text-lg">Brouillons</h2>
      {error ? <p role="alert">Brouillons indisponibles ({error}).</p> : !list ? <Loading /> : groups.length === 0 ? (
        <p className="text-sm text-muted">Aucun brouillon : lancez un essai à blanc.</p>
      ) : (
        <div className="space-y-4">
          {groups.map((g) => (
            <div key={g.dir}>
              <h3 className="text-sm font-medium">{DIRS[g.dir] ?? g.dir}</h3>
              <ul className="mt-1 space-y-0.5 text-sm">
                {g.files.map((f) => (
                  <li key={f.name} className="flex flex-wrap items-baseline justify-between gap-x-4">
                    <button type="button" onClick={() => open({ dir: g.dir, name: f.name })} className="break-all text-left text-accent hover:underline">{f.name}</button>
                    <span className="text-xs text-muted">{when(f.mtime)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
