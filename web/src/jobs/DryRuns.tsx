import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { getJson, type RunnerRun } from '../api';
import { renderInline } from '../inline-md';
import { t } from '../i18n';
import { Loading } from '../Loading';
import { Card } from '../motion-kit';
import { Dialog, when } from '../runner-kit';
import type { Job } from './model';

/** Folders the runner lets us read (its own allowlist), with the job each one belongs to. */
const DIRS: Record<string, string> = {
  'persona-review-dry': t('Revue des personas', 'Persona review'),
  'consolidate-dry': t('Consolidation de la mémoire', 'Memory consolidation'),
  'veille-link-dry': t('Liens de veille', 'Feed links'),
  'people-ingest-dry': t('Profils des proches', 'Profiles of close ones'),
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

/** One file, fetched and shown as read-only text. */
function DryFileBody({ file }: { file: DryRef }) {
  const [doc, setDoc] = useState<DryFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setDoc(null);
    setError(null);
    getJson<DryFile>(url(file)).then((d) => live && setDoc(d), (e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [file.dir, file.name]);
  if (error) return <p role="alert">{t(`Lecture impossible (${error}).`, `Cannot read (${error}).`)}</p>;
  if (!doc) return <Loading />;
  return (
    <>
      <Markdown text={doc.text} />
      {doc.truncated && <p className="mt-3 text-xs text-muted">{t('Fichier tronqué : seul le début est affiché.', 'File truncated: only the beginning is shown.')}</p>}
    </>
  );
}

export function ViewerHead({ title, sub, onClose }: { title: string; sub: ReactNode; onClose: () => void }) {
  return (
    <div className="mb-3 flex items-start justify-between gap-4">
      <div>
        <h2 className="text-lg">{title}</h2>
        <p className="text-xs text-muted break-all">{sub}</p>
      </div>
      <button type="button" onClick={onClose} className="btn rounded-full border border-border px-3 py-1 text-sm hover:text-accent">{t('Fermer', 'Close')}</button>
    </div>
  );
}

export function DryViewer({ file, onClose }: { file: DryRef; onClose: () => void }) {
  return (
    <Dialog title={t(`${DIRS[file.dir] ?? file.dir} : ${file.name}`, `${DIRS[file.dir] ?? file.dir}: ${file.name}`)} onClose={onClose} className="max-w-3xl">
      <ViewerHead title={DIRS[file.dir] ?? file.dir} sub={file.name} onClose={onClose} />
      <DryFileBody file={file} />
    </Dialog>
  );
}

/** The dry-run folder of a paired job (`persona-review` → `persona-review-dry`), else null. */
export function dryDirOf(jobId: string): string | null {
  const dir = jobId === 'memory-consolidate' ? 'consolidate-dry' : `${jobId}-dry`;
  return dir in DIRS ? dir : null;
}

/** A whole dry-run folder in one dialog: its files newest first, the selected one read below. */
export function DryFolderViewer({ dir, onClose }: { dir: string; onClose: () => void }) {
  const [files, setFiles] = useState<DryList['dirs'][number]['files'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    getJson<DryList>('/ui/runner/dry-runs.json').then(
      (d) => {
        if (!live) return;
        const f = d.dirs.find((x) => x.dir === dir)?.files ?? [];
        setFiles(f);
        setName(f[0]?.name ?? null);
      },
      (e: Error) => live && setError(e.message),
    );
    return () => { live = false; };
  }, [dir]);
  const current = files?.find((f) => f.name === name);
  return (
    <Dialog title={t(`${DIRS[dir] ?? dir} : propositions`, `${DIRS[dir] ?? dir}: proposals`)} onClose={onClose} className="max-w-3xl">
      <ViewerHead title={t(`${DIRS[dir] ?? dir} : propositions`, `${DIRS[dir] ?? dir}: proposals`)} sub={current ? `${current.name} · ${when(current.mtime)}` : ''} onClose={onClose} />
      {error ? <p role="alert">{t(`Propositions indisponibles (${error}).`, `Proposals unavailable (${error}).`)}</p> : !files ? <Loading /> : files.length === 0 || !name ? (
        <p className="text-sm text-muted">{t('Aucune proposition : lancez d’abord l’essai à blanc.', 'No proposals: run the dry run first.')}</p>
      ) : (
        <>
          {files.length > 1 && (
            <div className="mb-4 flex flex-wrap gap-1.5" role="group" aria-label={t('Fichiers', 'Files')}>
              {files.map((f) => (
                <button key={f.name} type="button" aria-pressed={f.name === name} onClick={() => setName(f.name)}
                  className={`btn rounded-full border px-3 py-1 text-xs ${f.name === name ? 'border-accent text-accent' : 'border-border text-muted hover:text-accent'}`}>
                  {f.name.replace(/\.md$/, '')}
                </button>
              ))}
            </div>
          )}
          <DryFileBody file={{ dir, name }} />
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
      <h2 className="mb-3 text-lg">{t('Brouillons', 'Drafts')}</h2>
      {error ? <p role="alert">{t(`Brouillons indisponibles (${error}).`, `Drafts unavailable (${error}).`)}</p> : !list ? <Loading /> : groups.length === 0 ? (
        <p className="text-sm text-muted">{t('Aucun brouillon : lancez un essai à blanc.', 'No drafts: run a dry run.')}</p>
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
