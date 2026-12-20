import type { IconName } from '../icons';
import type { RunnerRun, RunnerStatus } from '../api';
import { jobState, minutes, nf } from '../runner-kit';

export type Job = RunnerStatus['jobs'][number];
export type Spend = RunnerStatus['spend30'][string];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** The runner ignores a dry-run proposal older than this. */
export const STALE_MS = 7 * DAY;

/** Distance as "25 min" / "3 h" / "2 j", the unit chosen from the rounded value (never "60 min" or "24 h"). */
function span(abs: number): string {
  const min = Math.max(1, Math.round(abs / MIN));
  if (min < 60) return `${min} min`;
  const h = Math.round(abs / HOUR);
  return h < 24 ? `${h} h` : `${Math.round(abs / DAY)} j`;
}

/** "dans 3 h" / "il y a 21 h". `now` is passed in so callers (and tests) own the clock. */
export function relTime(iso: string | null, now: number): string {
  if (!iso) return '—';
  const diff = Date.parse(iso) - now;
  if (Number.isNaN(diff)) return '—';
  if (Math.abs(diff) < 45_000) return 'à l’instant';
  return diff > 0 ? `dans ${span(diff)}` : `il y a ${span(-diff)}`;
}

/** Distance to a future instant without the "dans": compact enough for a KPI tile. */
export const untilText = (iso: string, now: number) => (Date.parse(iso) - now < 45_000 ? 'maintenant' : span(Date.parse(iso) - now));

/** "toutes les 240 min" → "toutes les 4 h"; any other schedule text is the runner's own wording. */
export function scheduleText(schedule: string): string {
  const m = /^toutes les (\d+) min$/.exec(schedule);
  if (!m) return schedule;
  const n = Number(m[1]);
  if (n <= 0) return schedule;
  if (n % 1440 === 0) return n === 1440 ? 'chaque jour' : `tous les ${n / 1440} j`;
  if (n % 60 === 0) return n === 60 ? 'toutes les heures' : `toutes les ${n / 60} h`;
  return `toutes les ${n} min`;
}

interface Meta { title: string; icon: IconName; text: string }
const META: Record<string, Meta> = {
  'instagram-bookmarks': { title: 'Reels Instagram', icon: 'bookmark', text: 'Importe vos reels enregistrés dans le coffre sous forme de notes.' },
  'youtube-bookmarks': { title: 'Vidéos YouTube', icon: 'film', text: 'Importe les vidéos et shorts de votre playlist dans le coffre sous forme de notes.' },
  'github-stars': { title: 'Étoiles GitHub', icon: 'folderGit', text: 'Importe vos dépôts GitHub étoilés dans le coffre sous forme de notes.' },
  'daily-briefing': { title: 'Briefing du jour', icon: 'calendar', text: 'Envoie l’agenda enrichi du jour en notification.' },
  'investment-audit': { title: 'Audit du portefeuille', icon: 'chartLine', text: 'Rédige l’audit quotidien du portefeuille dans une note.' },
  quotes: { title: 'Cours de bourse', icon: 'trendingUp', text: 'Relève les cours des lignes et de la watchlist.' },
  'memory-consolidate': { title: 'Consolidation de la mémoire', icon: 'sparkles', text: 'Propose des notes « learned » à partir du coffre, sans rien écrire.' },
  'memory-consolidate-apply': { title: 'Consolidation de la mémoire', icon: 'sparkles', text: 'Écrit dans le coffre les notes « learned » proposées par l’essai à blanc.' },
  'persona-review': { title: 'Revue des personas', icon: 'bot', text: 'Propose des personas plus courts et signale les faits périmés, sans rien écrire.' },
  'persona-review-apply': { title: 'Revue des personas', icon: 'bot', text: 'Réécrit les personas et crée les notes de référence proposés par l’essai à blanc.' },
  'veille-link': { title: 'Liens de veille', icon: 'newspaper', text: 'Propose les topics liés à chaque reel de la veille, sans rien écrire.' },
  'veille-link-apply': { title: 'Liens de veille', icon: 'newspaper', text: 'Ajoute aux reels les topics proposés par l’essai à blanc.' },
  'people-ingest': { title: 'Profils des proches', icon: 'users', text: 'Propose des faits sur les personnes et animaux de vos notes, et les profils à créer, sans rien écrire.' },
  'people-ingest-apply': { title: 'Profils des proches', icon: 'users', text: 'Crée les nouveaux profils et ajoute les faits proposés par l’essai à blanc.' },
  'veille-reingest': { title: 'Réimport de veille', icon: 'refresh', text: 'Refait une note de veille depuis sa source. Se lance depuis la carte de la note, bouton « Réimporter ».' },
};
const APPLY_SUFFIX = ' : application';

/** French title, icon and one-line description; an unknown id falls back to the id and the runner's own text. */
export function jobMeta(j: Job): Meta {
  const m = META[j.id];
  if (!m) return { title: j.id, icon: 'plug', text: j.description };
  return j.id.endsWith('-apply') ? { ...m, title: m.title + APPLY_SUFFIX } : m;
}
export const jobTitle = (id: string, jobs: Job[]) => {
  const j = jobs.find((x) => x.id === id);
  return j ? jobMeta(j).title : id;
};

export const failing = (j: Job) => jobState(j).tone === 'danger';

export type Item = { kind: 'job'; job: Job } | { kind: 'pair'; dry: Job; apply: Job };

/** Joins `X` with `X-apply` when both exist; a lone twin stays a plain card. */
export function buildItems(jobs: Job[]): Item[] {
  const ids = new Set(jobs.map((j) => j.id));
  const paired = (j: Job) => j.id.endsWith('-apply') && ids.has(j.id.slice(0, -6));
  return jobs.flatMap((j): Item[] => {
    if (paired(j)) return [];
    const apply = jobs.find((a) => a.id === `${j.id}-apply`);
    return apply ? [{ kind: 'pair', dry: j, apply }] : [{ kind: 'job', job: j }];
  });
}

const jobsOf = (i: Item) => (i.kind === 'job' ? [i.job] : [i.dry, i.apply]);
const rank = (i: Item) => (jobsOf(i).some(failing) ? 0 : jobsOf(i).some((j) => j.running) ? 1 : 2);

/** Planned / manual sections, each failing first, then running, then the runner's order (stable sort). */
export function sections(jobs: Job[]): { planned: Item[]; manual: Item[] } {
  const items = buildItems(jobs);
  const sorted = (xs: Item[]) => [...xs].sort((a, b) => rank(a) - rank(b));
  const isManual = (i: Item) => (i.kind === 'job' ? i.job : i.dry).manual;
  // Full-width pairs go after the half-width cards so singles share rows instead of sitting alone between pairs.
  const grid = (xs: Item[]) => [...sorted(xs.filter((i) => i.kind === 'job')), ...sorted(xs.filter((i) => i.kind === 'pair'))];
  return { planned: grid(items.filter((i) => !isManual(i))), manual: grid(items.filter(isManual)) };
}

/** Why the proposals of a dry run may not be usable, or null. Never blocks "Appliquer": the runner may still hold a valid file. */
export function dryWarning(dry: Job, now: number): string | null {
  if (!dry.lastRunAt || Number.isNaN(Date.parse(dry.lastRunAt)) || !dry.lastResult) return 'L’essai à blanc n’a pas encore tourné : il n’y a peut-être rien à appliquer.';
  if (!dry.lastResult.ok) return 'Le dernier essai à blanc a échoué : les propositions peuvent manquer.';
  if (now - Date.parse(dry.lastRunAt) > STALE_MS) return 'Le dernier essai date de plus de 7 jours : le runner ignore les propositions de cet âge.';
  return null;
}

export interface Kpis { inError: number; running: number; next: { job: Job; at: string } | null }
export function kpis(jobs: Job[], now: number): Kpis {
  // A nextRunAt in the past is overdue (or the status is stale), not "next".
  const upcoming = jobs.filter((j) => !j.manual && !j.running && j.nextRunAt && Date.parse(j.nextRunAt) > now).sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!));
  const first = upcoming[0];
  return { inError: jobs.filter(failing).length, running: jobs.filter((j) => j.running).length, next: first ? { job: first, at: first.nextRunAt! } : null };
}

/** "30 j : 164 passages · 212 min · ≈ $6.41"; null without a spend entry, no $ part without tokens. */
export function costLine(s: Spend | undefined): string | null {
  if (!s) return null;
  const base = `30 j : ${nf.format(s.runs)} passage${s.runs > 1 ? 's' : ''} · ${minutes(s.ms)}`;
  return s.tokensIn + s.tokensOut > 0 ? `${base} · ≈ $${s.costUsd.toFixed(2)}` : base;
}

/** The latest run of a job (runs.json is newest first). */
export const latestRun = (runs: RunnerRun[] | null, id: string) => runs?.find((r) => r.job === id);
