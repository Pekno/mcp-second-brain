import type { IconName } from '../icons';
import type { RunnerRun, RunnerStatus } from '../api';
import { t } from '../i18n';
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
  return h < 24 ? `${h} h` : `${Math.round(abs / DAY)} ${t('j', 'd')}`;
}

/** "dans 3 h" / "il y a 21 h". `now` is passed in so callers (and tests) own the clock. */
export function relTime(iso: string | null, now: number): string {
  if (!iso) return '—';
  const diff = Date.parse(iso) - now;
  if (Number.isNaN(diff)) return '—';
  if (Math.abs(diff) < 45_000) return t('à l’instant', 'just now');
  return diff > 0 ? t(`dans ${span(diff)}`, `in ${span(diff)}`) : t(`il y a ${span(-diff)}`, `${span(-diff)} ago`);
}

/** Distance to a future instant without the "dans": compact enough for a KPI tile. */
export const untilText = (iso: string, now: number) => (Date.parse(iso) - now < 45_000 ? t('maintenant', 'now') : span(Date.parse(iso) - now));

/** "toutes les 240 min" → "toutes les 4 h"; any other schedule text is the runner's own wording. */
export function scheduleText(schedule: string): string {
  const daily = /^chaque jour à (\d\d:\d\d)$/.exec(schedule);
  if (daily) return t(schedule, `daily at ${daily[1]}`);
  const m = /^toutes les (\d+) min$/.exec(schedule);
  if (!m) return schedule;
  const n = Number(m[1]);
  if (n <= 0) return schedule;
  if (n % 1440 === 0) return n === 1440 ? t('chaque jour', 'every day') : t(`tous les ${n / 1440} j`, `every ${n / 1440} d`);
  if (n % 60 === 0) return n === 60 ? t('toutes les heures', 'every hour') : t(`toutes les ${n / 60} h`, `every ${n / 60} h`);
  return t(`toutes les ${n} min`, `every ${n} min`);
}

interface Meta { title: string; icon: IconName; text: string }
const META: Record<string, Meta> = {
  'instagram-bookmarks': { title: t('Reels Instagram', 'Instagram reels'), icon: 'bookmark', text: t('Importe vos reels enregistrés dans le coffre sous forme de notes.', 'Imports your saved reels into the vault as notes.') },
  'youtube-bookmarks': { title: t('Vidéos YouTube', 'YouTube videos'), icon: 'film', text: t('Importe les vidéos et shorts de votre playlist dans le coffre sous forme de notes.', 'Imports the videos and shorts of your playlist into the vault as notes.') },
  'github-stars': { title: t('Étoiles GitHub', 'GitHub stars'), icon: 'folderGit', text: t('Importe vos dépôts GitHub étoilés dans le coffre sous forme de notes.', 'Imports your starred GitHub repositories into the vault as notes.') },
  'daily-briefing': { title: t('Briefing du jour', 'Daily briefing'), icon: 'calendar', text: t('Envoie l’agenda enrichi du jour en notification.', 'Sends the day’s enriched agenda as a notification.') },
  'investment-audit': { title: t('Audit du portefeuille', 'Portfolio audit'), icon: 'chartLine', text: t('Rédige l’audit quotidien du portefeuille dans une note.', 'Writes the daily portfolio audit into a note.') },
  quotes: { title: t('Cours de bourse', 'Stock quotes'), icon: 'trendingUp', text: t('Relève les cours des lignes et de la watchlist.', 'Fetches the quotes of the positions and the watchlist.') },
  'memory-consolidate': { title: t('Consolidation de la mémoire', 'Memory consolidation'), icon: 'sparkles', text: t('Propose des notes « learned » à partir du coffre, sans rien écrire.', 'Proposes “learned” notes from the vault, writing nothing.') },
  'memory-consolidate-apply': { title: t('Consolidation de la mémoire', 'Memory consolidation'), icon: 'sparkles', text: t('Écrit dans le coffre les notes « learned » proposées par l’essai à blanc.', 'Writes to the vault the “learned” notes proposed by the dry run.') },
  'persona-review': { title: t('Revue des personas', 'Persona review'), icon: 'bot', text: t('Propose des personas plus courts et signale les faits périmés, sans rien écrire.', 'Proposes shorter personas and flags outdated facts, writing nothing.') },
  'persona-review-apply': { title: t('Revue des personas', 'Persona review'), icon: 'bot', text: t('Réécrit les personas et crée les notes de référence proposés par l’essai à blanc.', 'Rewrites the personas and creates the reference notes proposed by the dry run.') },
  'veille-link': { title: t('Liens de veille', 'Feed links'), icon: 'newspaper', text: t('Propose les topics liés à chaque reel de la veille, sans rien écrire.', 'Proposes the topics linked to each reel of the feed, writing nothing.') },
  'veille-link-apply': { title: t('Liens de veille', 'Feed links'), icon: 'newspaper', text: t('Ajoute aux reels les topics proposés par l’essai à blanc.', 'Adds to the reels the topics proposed by the dry run.') },
  'people-ingest': { title: t('Profils des proches', 'Profiles of close ones'), icon: 'users', text: t('Propose des faits sur les personnes et animaux de vos notes, et les profils à créer, sans rien écrire.', 'Proposes facts about the people and pets in your notes, and the profiles to create, writing nothing.') },
  'people-ingest-apply': { title: t('Profils des proches', 'Profiles of close ones'), icon: 'users', text: t('Crée les nouveaux profils et ajoute les faits proposés par l’essai à blanc.', 'Creates the new profiles and adds the facts proposed by the dry run.') },
  'veille-reingest': { title: t('Réimport de veille', 'Feed re-import'), icon: 'refresh', text: t('Refait une note de veille depuis sa source. Se lance depuis la carte de la note, bouton « Réimporter ».', 'Redoes a feed note from its source. Started from the note’s card, “Re-import” button.') },
};
const APPLY_SUFFIX = t(' : application', ': apply');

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
  if (!dry.lastRunAt || Number.isNaN(Date.parse(dry.lastRunAt)) || !dry.lastResult) return t('L’essai à blanc n’a pas encore tourné : il n’y a peut-être rien à appliquer.', 'The dry run has not run yet: there may be nothing to apply.');
  if (!dry.lastResult.ok) return t('Le dernier essai à blanc a échoué : les propositions peuvent manquer.', 'The last dry run failed: proposals may be missing.');
  if (now - Date.parse(dry.lastRunAt) > STALE_MS) return t('Le dernier essai date de plus de 7 jours : le runner ignore les propositions de cet âge.', 'The last dry run is more than 7 days old: the runner ignores proposals of that age.');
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
  const base = t(`30 j : ${nf.format(s.runs)} passage${s.runs > 1 ? 's' : ''} · ${minutes(s.ms)}`, `30 d: ${nf.format(s.runs)} run${s.runs > 1 ? 's' : ''} · ${minutes(s.ms)}`);
  return s.tokensIn + s.tokensOut > 0 ? `${base} · ≈ $${s.costUsd.toFixed(2)}` : base;
}

/** The latest run of a job (runs.json is newest first). */
export const latestRun = (runs: RunnerRun[] | null, id: string) => runs?.find((r) => r.job === id);
