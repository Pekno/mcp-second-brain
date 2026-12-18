import { beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SUMMARY, fakeBrain, fakeVault } from './fakes.js';

vi.mock('../src/claude.js', async (original) => ({
  ...(await original<typeof import('../src/claude.js')>()),
  runClaude: vi.fn(async () => SUMMARY),
}));

import { runClaude } from '../src/claude.js';
import { githubStarsJob } from '../src/jobs/github-stars.js';
import { diagnose } from '../src/alerts.js';
import { loadConfig } from '../src/config.js';
import { loadJson, saveJson } from '../src/jobs/types.js';
import type { ClaudeAuth } from '../src/claude.js';
import type { VaultClient } from '../src/vault.js';

const claudeMock = vi.mocked(runClaude);
const F = 'Bookmarks/Instagram';

const star = (full: string, at = '2026-11-02T10:00:00Z') => ({
  starred_at: at,
  repo: {
    full_name: full,
    html_url: `https://github.com/${full}`,
    description: 'A handy tool',
    language: 'TypeScript',
    topics: ['cli'],
    stargazers_count: 42,
    archived: false,
    pushed_at: '2026-10-01T00:00:00Z',
    homepage: null,
    license: { spdx_id: 'MIT' },
    owner: { login: full.split('/')[0] },
  },
});

/** GitHub's API: `pages` of stars, and a README (text) or a status per repo; an unknown repo has no README. */
function fakeGithub(pages: unknown[][] | number, readmes: Record<string, string | number> = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const http = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string> });
    const u = new URL(url);
    if (u.pathname.endsWith('/starred')) {
      if (typeof pages === 'number') return new Response('{"message":"API rate limit exceeded"}', { status: pages });
      return new Response(JSON.stringify(pages[Number(u.searchParams.get('page')) - 1] ?? []));
    }
    const r = readmes[u.pathname.slice('/repos/'.length, -'/readme'.length)] ?? 404;
    return typeof r === 'string' ? new Response(r) : new Response('nope', { status: r });
  }) as unknown as typeof fetch;
  return { http, calls };
}

let stateDir: string;

function jobWith(vault: VaultClient, github: ReturnType<typeof fakeGithub>, brain = fakeBrain(), env: Record<string, string> = {}) {
  const cfg = loadConfig({
    OBSIDIAN_API_URL: 'https://vault.example:27124',
    OBSIDIAN_API_KEY: 'k',
    STATE_DIR: stateDir,
    BRAIN_MCP_TOKEN: 'tok',
    GITHUB_STARS_USER: 'someone',
    ...env,
  } as NodeJS.ProcessEnv);
  return githubStarsJob(cfg, vault, {} as ClaudeAuth, brain.fetchImpl, github.http);
}

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-gh-'));
  claudeMock.mockClear();
});

describe('github-stars', () => {
  it('writes one note per new star: named after the repo and its star date, README in the prompt, no transcript', async () => {
    const github = fakeGithub([[star('Acme/Cool.Tool')]], { 'Acme/Cool.Tool': 'Install with <readme> npm' });
    const brain = fakeBrain();
    const result = await jobWith(fakeVault().vault, github, brain).run();
    expect(result).toMatchObject({ ok: true, items: 1, notes: [`${F}/2026-11-02_acme--cool.tool.md`], itemLog: [{ key: 'Acme/Cool.Tool', ok: true }] });
    const args = brain.notes()[0]!.args;
    expect(args).toMatchObject({
      topic: 'projects/bookmarked-instagram-ideas',
      type: 'reel',
      title: '2026-11-02_acme--cool.tool',
      tags: ['one', 'two', 'three'],
      extra_frontmatter: { source: 'https://github.com/Acme/Cool.Tool', author: 'Acme', saved: '2026-11-02', category: 'dev-tools' },
    });
    expect(args.body).toMatch(/^# Acme\/Cool\.Tool\n\n\*\*A thing\.\*\*/);
    expect(args.body).toContain('## Source\n\nhttps://github.com/Acme/Cool.Tool\n');
    expect(args.body).not.toContain('Transcript');
    const prompt = claudeMock.mock.calls[0]![0] as string;
    expect(prompt).toContain('Acme/Cool.Tool\nA handy tool\nLanguage: TypeScript\nTopics: cli\nStars: 42\nLicense: MIT\nLast push: 2026-10-01');
    expect(prompt).toContain('<readme>\nInstall with  npm\n</readme>'); // its own wrapper tag stripped
    expect(prompt).toContain('## Ideas & actions'); // the shared format follows the repository head
    expect(claudeMock).toHaveBeenCalledTimes(1); // no title call: the repo names the note
    expect(await loadJson(path.join(stateDir, 'github-stars.json'), [])).toEqual(['acme--cool.tool']);
    expect(github.calls[0]!.url).toBe('https://api.github.com/users/someone/starred?per_page=100&page=1');
    expect(github.calls[0]!.headers.Accept).toBe('application/vnd.github.star+json');
    expect(github.calls[0]!.headers.Authorization).toBeUndefined();
  });

  it('skips a star already in the folder or its trash (whatever the date) or in the state file, without asking Claude', async () => {
    await saveJson(path.join(stateDir, 'github-stars.json'), ['c--c']);
    const { vault } = fakeVault({ [F]: ['2025-01-01_a--a.md', '2026-12-01_some-reel.md'], [`${F}/Corbeille`]: ['2026-11-02_b--b.md'] });
    const github = fakeGithub([[star('a/a'), star('b/b'), star('c/c')]]);
    const brain = fakeBrain();
    expect(await jobWith(vault, github, brain).run()).toMatchObject({ ok: true, items: 0 });
    expect(claudeMock).not.toHaveBeenCalled();
    expect(brain.calls).toEqual([]); // not even the vocabulary: nothing to import
    expect(github.calls).toHaveLength(1);
  });

  it('pages until a short page, imports at most SCAN_AMOUNT a run, and sends the token when there is one', async () => {
    const full = Array.from({ length: 100 }, (_, i) => star(`o/r${i}`));
    const { vault } = fakeVault({ [F]: full.map((s) => `2026-11-02_${s.repo.full_name.replace('/', '--')}.md`) });
    const github = fakeGithub([full, [star('n/one'), star('n/two'), star('n/three')]]);
    const result = await jobWith(vault, github, fakeBrain(), { SCAN_AMOUNT: '2', GITHUB_PAT: 'ghp_x' }).run();
    expect(result.itemLog?.map((i) => i.key)).toEqual(['n/one', 'n/two']);
    expect(github.calls.filter((c) => c.url.includes('/starred')).map((c) => new URL(c.url).searchParams.get('page'))).toEqual(['1', '2']);
    expect(github.calls[0]!.headers.Authorization).toBe('Bearer ghp_x');
  });

  it('a refused listing fails the run with the rate-limit fix; a refused README fails only its repo', async () => {
    const run = jobWith(fakeVault().vault, fakeGithub(403)).run();
    await expect(run).rejects.toThrow(/GitHub stars listing failed \(403\).*rate limit/);
    expect(diagnose(await run.then(() => '', (e: Error) => e.message))).toMatch(/GITHUB_PAT/);

    const brain = fakeBrain();
    const result = await jobWith(fakeVault().vault, fakeGithub([[star('a/limited'), star('a/bare')]], { 'a/limited': 429 }), brain).run();
    expect(result.itemLog).toMatchObject([{ key: 'a/limited', ok: false }, { key: 'a/bare', ok: true }]); // no README at all is fine
    expect(result.message).toContain('1 repo(s) failed');
    expect(brain.notes().map((n) => n.args.title)).toEqual(['2026-11-02_a--bare']);
  });

  it('a note the brain says exists is remembered, so the repo is summarized once, not every run', async () => {
    const github = fakeGithub([[star('a/a')]]);
    const first = await jobWith(fakeVault().vault, github, fakeBrain({ createNote: 'exists' })).run();
    expect(first).toMatchObject({ ok: false, items: 0 });
    claudeMock.mockClear();
    expect(await jobWith(fakeVault().vault, github, fakeBrain({ createNote: 'exists' })).run()).toMatchObject({ ok: true, items: 0 });
    expect(claudeMock).not.toHaveBeenCalled();
  });

  it('a failed note write leaves the repo for the next run', async () => {
    const github = fakeGithub([[star('a/a')]]);
    expect(await jobWith(fakeVault().vault, github, fakeBrain({ createNote: 'fail' })).run()).toMatchObject({ ok: false });
    expect(await loadJson(path.join(stateDir, 'github-stars.json'), [])).toEqual([]);
    expect(await jobWith(fakeVault().vault, github).run()).toMatchObject({ ok: true, items: 1 });
  });

  it('fails before listing anything when no BRAIN_MCP is configured', async () => {
    const github = fakeGithub([[star('a/a')]]);
    await expect(jobWith(fakeVault().vault, github, fakeBrain(), { BRAIN_MCP_TOKEN: '' }).run()).rejects.toThrow(/BRAIN_MCP_/);
    expect(github.calls).toEqual([]);
  });
});
