import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Job, JobResult } from './types.js';
import { loadJson, saveJson } from './types.js';
import { hasBrainMcp, runClaude } from '../claude.js';
import type { ClaudeAuth } from '../claude.js';
import { openBrain } from '../brain-client.js';
import type { RunnerConfig } from '../config.js';
import { log } from '../log.js';
import { loadTopicChoices, pickTopics, topicsBlock } from '../topics.js';
import { BOOKMARKS_TOPIC } from './instagram-bookmarks.js';
import { firstJsonObject, PROPOSAL_MAX_AGE_DAYS, type Brain } from './memory-consolidate.js';

/**
 * Backfill for reels saved before the import linked topics: two manual jobs, like persona-review.
 * The dry run asks Claude (no tools, title/description/tags/category only, in batches) which topics
 * each unlinked reel belongs to and writes proposals to STATE_DIR; the apply never calls Claude, it
 * adds exactly those topics to each reel's `domain` through `update_note`, skipping a reel whose
 * domain changed since the dry run.
 */

export const BATCH_SIZE = 20;
const DRY_DIR = 'veille-link-dry';

const answerSchema = z.object({ reels: z.array(z.object({ id: z.number(), topics: z.array(z.string()).default([]) })) });

interface Proposal {
  date: string;
  items: { path: string; /** domain as the dry run read it */ domain: string[]; topics: string[] }[];
}

export interface VeilleLinkDeps {
  brain: Brain;
  claude?: (prompt: string) => Promise<string>;
  rules?: string;
  stateDir: string;
  today: string;
  apply: boolean;
}

const daysBetween = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / 86_400_000;
const oneLine = (s: string, n = 200): string => s.replace(/\s+/g, ' ').trim().slice(0, n);
const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const domainOf = (fm: Record<string, unknown>): string[] | undefined =>
  Array.isArray(fm.domain) && fm.domain.every((d) => typeof d === 'string') ? (fm.domain as string[]) : undefined;

export async function linkReels(deps: VeilleLinkDeps): Promise<JobResult> {
  const { brain, stateDir, today, apply } = deps;
  const call = (tool: string, args: Record<string, unknown>): Promise<unknown> => brain.call(tool, args);
  const file = path.join(stateDir, DRY_DIR, 'proposals.json');
  const warnings: string[] = [];
  const choices = await loadTopicChoices(call, BOOKMARKS_TOPIC);
  if (choices.length === 0) return { ok: true, items: 0, message: 'no topic to link reels to (none offered by the brain)' };

  if (apply) {
    const stored = await loadJson<Proposal | null>(file, null);
    if (!stored) return { ok: true, items: 0, message: 'no dry-run proposals — run veille-link first, nothing written' };
    if (!(daysBetween(stored.date, today) <= PROPOSAL_MAX_AGE_DAYS)) {
      return { ok: true, items: 0, message: `the dry-run proposals are older than ${PROPOSAL_MAX_AGE_DAYS} days, run veille-link again — nothing written` };
    }
    let done = 0;
    let skipped = 0;
    for (const it of stored.items) {
      try {
        const n = await brain.call<{ frontmatter?: Record<string, unknown> }>('get_note', { path: it.path });
        const domain = domainOf(n.frontmatter ?? {});
        if (!domain || !sameList(domain, it.domain)) {
          skipped++;
          continue;
        }
        const topics = pickTopics(it.topics, choices).filter((t) => !domain.includes(t)); // re-checked: a topic may have turned high since
        if (topics.length === 0) continue;
        await brain.call('update_note', { path: it.path, frontmatter_patch: { domain: [...domain, ...topics] } });
        done++;
      } catch (e) {
        warnings.push(`${it.path}: ${(e as Error).message}`);
      }
    }
    await fs.rm(file, { force: true }); // an applied proposal cannot be applied twice
    return {
      ok: true,
      items: done,
      message: `${done} reel(s) linked, ${skipped} skipped (changed since the dry run)`,
      ...(warnings.length && { warnings }),
    };
  }

  if (!deps.claude || deps.rules === undefined) throw new Error('the dry run needs Claude and the rules');
  const { notes } = await brain.call<{ notes: { path: string; title: string }[] }>('list_notes', { topic: BOOKMARKS_TOPIC });
  interface Reel { path: string; domain: string[]; text: string }
  const reels: Reel[] = [];
  for (const n of notes) {
    try {
      const note = await brain.call<{ frontmatter?: Record<string, unknown>; body?: string }>('get_note', { path: n.path });
      const fm = note.frontmatter ?? {};
      const domain = domainOf(fm);
      // Only reels with no related topic yet; a malformed domain is left alone.
      if (fm.type !== 'reel' || !domain || domain.some((d) => d !== BOOKMARKS_TOPIC)) continue;
      const description = (note.body ?? '').split('\n').map((l) => l.trim()).find((l) => /^\*\*[^*].*\*\*$/.test(l)) ?? '';
      const tags = Array.isArray(fm.tags) ? fm.tags.map(String).join(', ') : '';
      reels.push({ path: n.path, domain, text: `title: ${oneLine(n.title, 100)} | description: ${oneLine(description)} | tags: ${tags} | category: ${String(fm.category ?? '')}` });
    } catch (e) {
      warnings.push(`${n.path}: ${(e as Error).message}`);
    }
  }

  const items: Proposal['items'] = [];
  for (let i = 0; i < reels.length; i += BATCH_SIZE) {
    const batch = reels.slice(i, i + BATCH_SIZE);
    const prompt = [
      deps.rules.trim(),
      '',
      '<topics>',
      topicsBlock(choices),
      '</topics>',
      '',
      '<reels>',
      ...batch.map((r, k) => `${k + 1}. ${r.text}`),
      '</reels>',
    ].join('\n');
    try {
      const parsed = answerSchema.safeParse(firstJsonObject(await deps.claude(prompt)));
      if (!parsed.success) throw new Error("Claude's answer was not valid JSON");
      for (const a of parsed.data.reels) {
        const r = batch[a.id - 1];
        const topics = r ? pickTopics(a.topics, choices) : [];
        if (r && topics.length) items.push({ path: r.path, domain: r.domain, topics });
      }
    } catch (e) {
      log.warn('veille-link batch failed', { from: i, error: (e as Error).message });
      warnings.push(`reels ${i + 1}-${i + batch.length}: ${(e as Error).message}, skipped`);
    }
  }

  const count = new Map<string, number>();
  for (const it of items) for (const t of it.topics) count.set(t, (count.get(t) ?? 0) + 1);
  const title = new Map(reels.map((r) => [r.path, r.path.split('/').pop()!.replace(/\.md$/, '')]));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    path.join(path.dirname(file), 'proposals.md'),
    [
      `<!-- dry run ${today} -->`,
      `${items.length} of ${reels.length} unlinked reel(s) get a topic.`,
      ...[...count].map(([t, c]) => `- ${t}: ${c}`),
      '',
      ...items.map((it) => `- ${title.get(it.path)} → ${it.topics.join(', ')}`),
      '',
    ].join('\n'),
    'utf8',
  );
  await saveJson(file, { date: today, items } satisfies Proposal);
  return {
    ok: true,
    items: items.length,
    message: `${items.length} of ${reels.length} reel(s) proposed — read ${DRY_DIR}/proposals.md, then run veille-link-apply`,
    ...(warnings.length && { warnings }),
  };
}

/** The two manual jobs: the dry run (default) and the apply. */
export function veilleLinkJobs(cfg: RunnerConfig, auth: ClaudeAuth, fetchImpl: typeof fetch = fetch): Job[] {
  const make = (apply: boolean): Job => ({
    id: apply ? 'veille-link-apply' : 'veille-link',
    description: apply
      ? 'add the proposed related topics to reels (through the brain) · manual, run the dry run first'
      : 'dry run: which topics each unlinked reel belongs to → state volume, nothing written to the brain · manual',
    intervalMinutes: 7 * 24 * 60,
    jitterMinutes: 0,
    manual: true,
    async run(): Promise<JobResult> {
      if (!hasBrainMcp(cfg)) return { ok: true, items: 0, message: 'dormant — the brain is not configured' };
      const brain = await openBrain(cfg, fetchImpl);
      return linkReels({
        brain,
        ...(apply
          ? {}
          : {
              rules: await fs.readFile(path.resolve('prompts/veille-link.md'), 'utf8'),
              claude: (prompt: string) => runClaude(prompt, cfg, auth, 600_000),
            }),
        stateDir: cfg.STATE_DIR,
        today: new Date().toISOString().slice(0, 10),
        apply,
      });
    },
  });
  return [make(false), make(true)];
}
