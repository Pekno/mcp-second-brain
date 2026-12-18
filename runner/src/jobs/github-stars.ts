import path from 'node:path';
import { z } from 'zod';
import { log } from '../log.js';
import { loadJson, saveJson } from './types.js';
import type { Job, JobResult } from './types.js';
import type { ClaudeAuth } from '../claude.js';
import { BrainToolError } from '../brain-client.js';
import { veilleBody } from '../note.js';
import { loadSummaryPrompt, openVeille } from '../veille.js';
import type { VaultClient } from '../vault.js';
import type { RunnerConfig } from '../config.js';

/**
 * Starred GitHub repositories → veille notes, next to the reels: description + README summarized
 * by Claude, the note written through the brain. Stars are public, so the GitHub API needs no
 * sign-in; GITHUB_PAT only lifts the rate limit. Existing stars are imported too, newest first,
 * SCAN_AMOUNT per run.
 *
 * Idempotence: a repo's note is named `{starred date}_{owner}--{repo}`, so the vault folder (and
 * its trash) is the durable index, whatever the date. github-stars.json on the state volume is a
 * second one, for a brain whose topic folder is not VAULT_FOLDER.
 */

const API = 'https://api.github.com';
const PER_PAGE = 100;
/** A README can be a book; the head of it says what the project is. */
const README_MAX = 20_000;
/** Mirrors the brain's TRASH_DIR (src/brain/veille.ts): a trashed repo must not come back. */
const TRASH_DIR = 'Corbeille';

const StarSchema = z.object({
  starred_at: z.string(),
  repo: z.object({
    full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    html_url: z.string().url(),
    description: z.string().nullish(),
    language: z.string().nullish(),
    topics: z.array(z.string()).default([]),
    stargazers_count: z.number().default(0),
    archived: z.boolean().default(false),
    pushed_at: z.string().nullish(),
    homepage: z.string().nullish(),
    license: z.object({ spdx_id: z.string().nullish() }).nullish(),
    owner: z.object({ login: z.string() }),
  }),
});
type Star = z.infer<typeof StarSchema>;

/** `owner--repo`, lowercase: an owner never holds two hyphens in a row, so two repos never share one. */
const slugOf = (s: Star): string => s.repo.full_name.toLowerCase().replace('/', '--');

/** The repository's facts, one per line, as the summarizer reads them. */
function facts(r: Star['repo']): string {
  return [
    r.full_name,
    r.description,
    r.language && `Language: ${r.language}`,
    r.topics.length > 0 && `Topics: ${r.topics.join(', ')}`,
    `Stars: ${r.stargazers_count}`,
    r.license?.spdx_id && `License: ${r.license.spdx_id}`,
    r.homepage && `Homepage: ${r.homepage}`,
    r.pushed_at && `Last push: ${r.pushed_at.slice(0, 10)}`,
    r.archived && 'Archived: yes (read-only, no longer maintained)',
  ]
    .filter(Boolean)
    .join('\n');
}

export function githubStarsJob(
  cfg: RunnerConfig,
  vault: VaultClient,
  auth: ClaudeAuth,
  fetchImpl: typeof fetch = fetch,
  /** GitHub's API, apart from `fetchImpl` (the brain's): tests answer the two differently. */
  http: typeof fetch = fetch,
): Job {
  const doneFile = path.join(cfg.STATE_DIR, 'github-stars.json');

  async function github(pathname: string, accept: string, what: string): Promise<Response> {
    const res = await http(`${API}${pathname}`, {
      headers: {
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'second-brain-runner',
        ...(cfg.GITHUB_PAT && { Authorization: `Bearer ${cfg.GITHUB_PAT}` }),
      },
    });
    if (!res.ok && res.status !== 404) throw new Error(`GitHub ${what} failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    return res;
  }

  async function listStars(page: number): Promise<Star[]> {
    const res = await github(`/users/${cfg.GITHUB_STARS_USER}/starred?per_page=${PER_PAGE}&page=${page}`, 'application/vnd.github.star+json', 'stars listing');
    if (!res.ok) throw new Error(`GitHub stars listing failed (404): no user ${cfg.GITHUB_STARS_USER}`);
    return z.array(StarSchema).parse(await res.json());
  }

  /** The README as raw text; '' when the repository has none. */
  async function readme(fullName: string): Promise<string> {
    const res = await github(`/repos/${fullName}/readme`, 'application/vnd.github.raw+json', 'README');
    return res.ok ? (await res.text()).slice(0, README_MAX) : '';
  }

  return {
    id: 'github-stars',
    description: `starred GitHub repos → Obsidian notes · every ${cfg.INTERVAL_MINUTES % 60 === 0 ? `${cfg.INTERVAL_MINUTES / 60}h` : `${cfg.INTERVAL_MINUTES}min`}`,
    intervalMinutes: cfg.INTERVAL_MINUTES,
    jitterMinutes: cfg.JITTER_MINUTES,
    async run(): Promise<JobResult> {
      const veille = await openVeille(cfg, vault, auth, fetchImpl, 'repo');
      const template = await loadSummaryPrompt('summarize-repo.md');
      const done = new Set(await loadJson<string[]>(doneFile, []));
      // A failed listing throws on purpose: without the index, a run could only guess.
      const inVault = new Set<string>();
      for (const folder of [cfg.VAULT_FOLDER, `${cfg.VAULT_FOLDER}/${TRASH_DIR}`]) {
        for (const name of await vault.list(folder)) {
          const slug = /^\d{4}-\d{2}-\d{2}_(.+)\.md$/.exec(name)?.[1];
          if (slug) inVault.add(slug);
        }
      }

      const fresh: Star[] = [];
      for (let page = 1; page <= cfg.SCAN_MAX_PAGES && fresh.length < cfg.SCAN_AMOUNT; page++) {
        const stars = await listStars(page);
        fresh.push(...stars.filter((s) => !done.has(slugOf(s)) && !inVault.has(slugOf(s))));
        if (stars.length < PER_PAGE) break;
      }
      fresh.splice(cfg.SCAN_AMOUNT);
      log.info('new stars', { count: fresh.length });

      if (fresh.length > 0) await veille.prepare();
      return veille.run(fresh, (s) => s.repo.full_name, async (s) => {
        const r = s.repo;
        const summary = await veille.summarize(template, { description: facts(r), readme: await readme(r.full_name) });
        const saved = s.starred_at.slice(0, 10);
        const imported = async (): Promise<void> => {
          done.add(slugOf(s));
          await saveJson(doneFile, [...done].sort());
        };
        try {
          const notePath = await veille.write({
            title: `${saved}_${slugOf(s)}`,
            source: r.html_url,
            author: r.owner.login,
            saved,
            summary,
            body: veilleBody({ title: r.full_name, body: summary.body, source: r.html_url }),
          });
          await imported();
          return notePath;
        } catch (e) {
          // The note is already there, in a folder the listing above does not cover: never summarize it again.
          if (e instanceof BrainToolError && e.code === 'target_exists') await imported();
          throw e;
        }
      });
    },
  };
}
