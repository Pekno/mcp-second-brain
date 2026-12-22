import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { log } from '../log.js';
import { loadJson, saveJson } from './types.js';
import type { Job, JobResult } from './types.js';
import type { ClaudeAuth } from '../claude.js';
import { BrainToolError } from '../brain-client.js';
import { veilleBody } from '../note.js';
import { pictureStill } from '../still.js';
import type { Exec } from '../transcribe.js';
import { loadSummaryPrompt, openVeille } from '../veille.js';
import type { VeilleSource } from '../veille.js';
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
 *
 * Picture: the first real picture of the README (its logo or its demo) is kept as
 * `media/gh-{repo id}.jpg` and embedded in the note, which is what gives the card its image. A
 * note written before that gets its picture from a later run, with what is left of the run's
 * SCAN_AMOUNT READMEs; github-pictures-done.json lists the repos that need no further try.
 */

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const PER_PAGE = 100;
/** A README can be a book; the head of it says what the project is. */
const README_MAX = 20_000;
/** Mirrors the brain's TRASH_DIR (src/brain/veille.ts): a trashed repo must not come back. */
const TRASH_DIR = 'Corbeille';
/** GitHub's own file and upload hosts: the runner fetches no other address a README names. */
const PICTURE_HOSTS = new Set(['raw.githubusercontent.com', 'user-images.githubusercontent.com']);
/** Pictures tried per README before the repo goes without one, out of its first PICTURE_SCAN. */
const PICTURE_TRIES = 3;
const PICTURE_SCAN = 5;
const PICTURE_MAX_BYTES = 25 * 1024 * 1024;
/** Failures in a row that end a run's pass over earlier notes: a rate limit or a vault that is down fails them all. */
const PICTURE_FAILURES_MAX = 3;

/** The README has real pictures and ffmpeg converted none: a fault to fix, not a repo without a picture. */
class NotConverted extends Error {}
/** Markdown `![alt](url)` and HTML `<img src>`. */
const IMAGE_REF = /!\[[^\]]*\]\(\s*<?([^\s)>]+)|<img\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi;

/**
 * The first pictures a README shows, as addresses to fetch: an animated demo (a .gif) ahead of the
 * rest, which says more on a card than the logo above it, otherwise in the README's order. Only
 * GitHub's file and upload hosts pass, which also drops the badges other sites serve; a path
 * inside the repository is read from its default branch.
 */
export function pictureUrls(fullName: string, readme: string): string[] {
  const urls: string[] = [];
  for (const m of readme.matchAll(IMAGE_REF)) {
    const ref = (m[1] ?? m[2] ?? '').replace(/&amp;/g, '&');
    if (/badge|#gh-dark-mode-only/i.test(ref)) continue; // a badge is no picture; a dark twin has a light one
    let url: URL;
    try {
      // shortcut: a relative path is read from the repository root, so a README kept in docs/ loses
      // its pictures; resolve against the README's own folder if that turns out to matter.
      url = /^https?:\/\//i.test(ref) ? new URL(ref) : new URL(ref.replace(/^\/+/, ''), `${RAW}/${fullName}/HEAD/`);
    } catch {
      continue;
    }
    const file = /^\/([\w.-]+\/[\w.-]+)\/(?:blob|raw)\/(.+)$/.exec(url.pathname);
    if (url.hostname === 'github.com' && file) url = new URL(`${RAW}/${file[1]}/${file[2]}`);
    const upload = url.hostname === 'github.com' && url.pathname.startsWith('/user-attachments/assets/');
    if (url.protocol === 'https:' && (PICTURE_HOSTS.has(url.hostname) || upload) && !urls.includes(url.href)) urls.push(url.href);
  }
  const gif = (u: string): number => Number(/\.gif$/i.test(new URL(u).pathname));
  return urls.slice(0, PICTURE_SCAN).sort((a, b) => gif(b) - gif(a));
}

/** PNG, JPEG, GIF or WebP by its first bytes: ffmpeg is only ever handed a real still picture, whatever the address claimed. */
function isPicture(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 12)).toString('latin1');
  return head.startsWith('\x89PNG') || head.startsWith('\xff\xd8\xff') || head.startsWith('GIF8') || (head.startsWith('RIFF') && head.slice(8) === 'WEBP');
}

const StarSchema = z.object({
  starred_at: z.string(),
  repo: z.object({
    id: z.number().int(),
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

/** A repository note's body; `file` is its picture in media/, when it has one. */
const repoBody = (r: Star['repo'], summary: string, file?: string | null): string =>
  veilleBody({ title: r.full_name, body: summary, source: file ? `${r.html_url}\n\n![[${file}]]` : r.html_url });

export function githubStarsJob(
  cfg: RunnerConfig,
  vault: VaultClient,
  auth: ClaudeAuth,
  fetchImpl: typeof fetch = fetch,
  /** GitHub's API, apart from `fetchImpl` (the brain's): tests answer the two differently. */
  http: typeof fetch = fetch,
  exec?: Exec,
): Job & VeilleSource {
  const doneFile = path.join(cfg.STATE_DIR, 'github-stars.json');
  const settledFile = path.join(cfg.STATE_DIR, 'github-pictures-done.json');
  const stagingDir = path.join(cfg.STATE_DIR, 'staging');
  const mediaFolder = `${cfg.VAULT_FOLDER}/media`;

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

  /** One picture's bytes, or null when the address holds none. Sent without the token: that is the API's alone. */
  async function download(url: string): Promise<Uint8Array | null> {
    const res = await http(url, { headers: { 'User-Agent': 'second-brain-runner' }, signal: AbortSignal.timeout(30_000) });
    if (res.status >= 500 || res.status === 429) throw new Error(`picture host answered ${res.status}`);
    if (!res.ok || Number(res.headers.get('content-length') ?? 0) > PICTURE_MAX_BYTES) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.byteLength <= PICTURE_MAX_BYTES && isPicture(bytes) ? bytes : null;
  }

  /**
   * The README's first usable picture, stored as `media/gh-{repo id}.jpg`: returns that file name,
   * or null when the README offers none. Throws on network or vault trouble, and when ffmpeg
   * refuses every real picture: none of these says the repo has no picture, so a later run asks again.
   */
  async function picture(r: Star['repo'], text: string): Promise<string | null> {
    const name = `gh-${r.id}.jpg`;
    const src = path.join(stagingDir, `gh-${r.id}.src`);
    const out = path.join(stagingDir, name);
    let refused = '';
    for (const url of pictureUrls(r.full_name, text).slice(0, PICTURE_TRIES)) {
      const bytes = await download(url);
      if (!bytes) continue;
      let jpeg: Uint8Array;
      try {
        await fs.mkdir(stagingDir, { recursive: true });
        await fs.writeFile(src, bytes);
        await pictureStill(src, out, exec);
        jpeg = await fs.readFile(out);
      } catch (e) {
        refused = (e as Error).message.trim().split('\n').pop() ?? '';
        log.warn('picture not converted, trying the next one', { repo: r.full_name, url, error: (e as Error).message });
        continue;
      } finally {
        await Promise.all([fs.unlink(src), fs.unlink(out)].map((p) => p.catch(() => {})));
      }
      await vault.putBinary(`${mediaFolder}/${name}`, jpeg);
      return name;
    }
    if (refused) throw new NotConverted(`ffmpeg converted none of the README's pictures: ${refused.slice(0, 200)}`);
    return null;
  }

  return {
    id: 'github-stars',
    // Only the address the import itself writes (the repository's `html_url`).
    keyOf: (source) => /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/.exec(source)?.[1],
    async redo(fullName, veille, note) {
      const res = await github(`/repos/${fullName}`, 'application/vnd.github+json', 'repository lookup');
      if (!res.ok) throw new Error(`GitHub repository ${fullName} not found (deleted or made private)`);
      const r = StarSchema.shape.repo.parse(await res.json());
      const summary = await veille.summarize(await loadSummaryPrompt('summarize-repo.md', cfg.APP_LANGUAGE), { description: facts(r), readme: await readme(r.full_name) });
      // The picture the note embeds is kept as it is; a note without one stays without.
      const file = `gh-${r.id}.jpg`;
      return { summary, body: repoBody(r, summary.body, note.includes(`![[${file}]]`) ? file : null) };
    },
    description: `starred GitHub repos → Obsidian notes · every ${cfg.INTERVAL_MINUTES % 60 === 0 ? `${cfg.INTERVAL_MINUTES / 60}h` : `${cfg.INTERVAL_MINUTES}min`}`,
    intervalMinutes: cfg.INTERVAL_MINUTES,
    jitterMinutes: cfg.JITTER_MINUTES,
    async run(): Promise<JobResult> {
      const veille = await openVeille(cfg, vault, auth, fetchImpl, 'repo');
      const template = await loadSummaryPrompt('summarize-repo.md', cfg.APP_LANGUAGE);
      const done = new Set(await loadJson<string[]>(doneFile, []));
      const settled = new Set(await loadJson<string[]>(settledFile, []));
      const settle = async (s: Star): Promise<void> => {
        settled.add(slugOf(s));
        await saveJson(settledFile, [...settled].sort());
      };
      // A failed listing throws on purpose: without the index, a run could only guess.
      const inVault = new Set<string>();
      /** slug → note path, for the notes still in the folder (a trashed one gets no picture). */
      const live = new Map<string, string>();
      for (const folder of [cfg.VAULT_FOLDER, `${cfg.VAULT_FOLDER}/${TRASH_DIR}`]) {
        for (const name of await vault.list(folder)) {
          const slug = /^\d{4}-\d{2}-\d{2}_(.+)\.md$/.exec(name)?.[1];
          if (!slug) continue;
          inVault.add(slug);
          if (folder === cfg.VAULT_FOLDER) live.set(slug, `${folder}/${name}`);
        }
      }

      const listed: Star[] = [];
      const fresh: Star[] = [];
      for (let page = 1; page <= cfg.SCAN_MAX_PAGES && fresh.length < cfg.SCAN_AMOUNT; page++) {
        const stars = await listStars(page);
        listed.push(...stars);
        fresh.push(...stars.filter((s) => !done.has(slugOf(s)) && !inVault.has(slugOf(s))));
        if (stars.length < PER_PAGE) break;
      }
      fresh.splice(cfg.SCAN_AMOUNT);
      log.info('new stars', { count: fresh.length });

      if (fresh.length > 0) await veille.prepare();
      const result = await veille.run(fresh, (s) => s.repo.full_name, async (s) => {
        const r = s.repo;
        const text = await readme(r.full_name);
        const summary = await veille.summarize(template, { description: facts(r), readme: text });
        // Best effort: a repo is imported with or without its picture, and a later run tries again.
        let file: string | null | undefined;
        try {
          file = await picture(r, text);
        } catch (e) {
          log.warn('no picture this time, repo imported without one', { repo: r.full_name, error: (e as Error).message });
        }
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
            body: repoBody(r, summary.body, file),
          });
          await imported();
          if (file !== undefined) await settle(s);
          return notePath;
        } catch (e) {
          // The note is already there, in a folder the listing above does not cover: never summarize it again.
          if (e instanceof BrainToolError && e.code === 'target_exists') await imported();
          throw e;
        }
      });

      // Notes written without a picture, with the READMEs this run has not spent on new stars.
      const waiting = listed.filter((s) => live.has(slugOf(s)) && !settled.has(slugOf(s)));
      let added = 0;
      let without = 0;
      let left = waiting.length;
      let failures = 0; // in a row
      let lastError = '';
      for (const s of waiting.slice(0, cfg.SCAN_AMOUNT - fresh.length)) {
        if (failures >= PICTURE_FAILURES_MAX) break;
        const notePath = live.get(slugOf(s))!;
        try {
          // The note itself says whether it has one: the state file can be lost, the embed cannot be doubled.
          if (!(await vault.get(notePath)).includes(`![[gh-${s.repo.id}.jpg]]`)) {
            const file = await picture(s.repo, await readme(s.repo.full_name));
            if (file) {
              await veille.append(notePath, `\n![[${file}]]\n`);
              added++;
            } else {
              without++;
            }
          }
          await settle(s);
          left--;
          failures = 0;
        } catch (e) {
          // This repo waits for a later run and the pass goes on: one repo in trouble must not hold back the others.
          if (!(e instanceof NotConverted)) failures++; // a picture ffmpeg refuses says nothing of the next repo
          lastError = (e as Error).message;
          log.warn('no picture for an earlier note this time', { repo: s.repo.full_name, error: lastError });
        }
      }
      // Nothing to say once every note is settled. A failed run keeps its message as it is: alerts
      // compare it from one run to the next.
      if (waiting.length === 0 || !result.ok) return result;
      const report = [
        `pictures: ${added} added`,
        without > 0 && `${without} repo(s) without a usable one`,
        left > 0 && `${left} left for later runs`,
      ].filter(Boolean).join(', ');
      log.info('pictures for earlier notes', { added, without, left, ...(lastError && { lastError }) });
      return { ...result, message: lastError ? `${report} — last error: ${lastError}` : report };
    },
  };
}
