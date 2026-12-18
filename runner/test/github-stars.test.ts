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
import { githubStarsJob, pictureUrls } from '../src/jobs/github-stars.js';
import { diagnose } from '../src/alerts.js';
import { loadConfig } from '../src/config.js';
import { loadJson, saveJson } from '../src/jobs/types.js';
import type { ClaudeAuth } from '../src/claude.js';
import type { VaultClient } from '../src/vault.js';

const claudeMock = vi.mocked(runClaude);
const F = 'Bookmarks/Instagram';

const star = (full: string, at = '2026-11-02T10:00:00Z', id = 7) => ({
  starred_at: at,
  repo: {
    id,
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

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

/**
 * GitHub's API: `pages` of stars, and a README (text) or a status per repo; an unknown repo has no
 * README. `files` are what its other hosts serve, by address: bytes, or a status.
 */
function fakeGithub(pages: unknown[][] | number, readmes: Record<string, string | number> = {}, files: Record<string, Uint8Array | number> = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const http = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string> });
    const u = new URL(url);
    if (u.hostname !== 'api.github.com') {
      const f = files[url] ?? 404;
      return typeof f === 'number' ? new Response('nope', { status: f }) : new Response(f);
    }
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

/** ffmpeg "writes" the jpeg it is asked for, or fails. */
function fakeFfmpeg(fail = false) {
  const runs: string[][] = [];
  const exec = async (_file: string, args: string[]) => {
    runs.push(args);
    if (fail) throw new Error('ffmpeg exploded');
    await fs.writeFile(args.at(-1)!, 'jpegbytes');
    return { stdout: '' };
  };
  return { exec, runs };
}

function jobWith(vault: VaultClient, github: ReturnType<typeof fakeGithub>, brain = fakeBrain(), env: Record<string, string> = {}, exec = fakeFfmpeg().exec) {
  const cfg = loadConfig({
    OBSIDIAN_API_URL: 'https://vault.example:27124',
    OBSIDIAN_API_KEY: 'k',
    STATE_DIR: stateDir,
    BRAIN_MCP_TOKEN: 'tok',
    GITHUB_STARS_USER: 'someone',
    ...env,
  } as NodeJS.ProcessEnv);
  return githubStarsJob(cfg, vault, {} as ClaudeAuth, brain.fetchImpl, github.http, exec);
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
    // One README more, for the picture the note in the folder lacks; the trashed and the unseen ones get none.
    expect(github.calls.map((c) => new URL(c.url).pathname)).toEqual(['/users/someone/starred', '/repos/a/a/readme']);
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

  const README = [
    '<img src="https://img.shields.io/badge/license-MIT-blue">',
    '![CI](https://github.com/Acme/Cool.Tool/actions/workflows/ci.yml/badge.svg)',
    '![logo](assets/logo-dark.png#gh-dark-mode-only)',
    '<img alt="demo" src="./assets/demo.gif" width="420">',
    '![shot](https://github.com/Acme/Cool.Tool/blob/main/docs/shot.png?raw=true)',
  ].join('\n');
  const DEMO = 'https://raw.githubusercontent.com/Acme/Cool.Tool/HEAD/assets/demo.gif';
  const SHOT = 'https://raw.githubusercontent.com/Acme/Cool.Tool/main/docs/shot.png';

  it('reads the pictures of a README in order, from GitHub hosts only, without badges or dark twins', () => {
    expect(pictureUrls('Acme/Cool.Tool', README)).toEqual([DEMO, SHOT]);
    // An animated demo goes ahead of the logo above it, when it is among the first five pictures.
    const six = ['logo.png', 'a.png', 'b.png', 'c.png', 'demo.gif', 'late.gif'].map((f) => `![x](${f})`).join('\n');
    expect(pictureUrls('o/r', six).map((u) => u.split('/').pop())).toEqual(['demo.gif', 'logo.png', 'a.png', 'b.png', 'c.png']);
    expect(
      pictureUrls('o/r', [
        '![a](/docs/a.png)', // from the repository root
        '![b](https://user-images.githubusercontent.com/1/b.png)',
        '<img src="https://github.com/user-attachments/assets/abc-123">',
        '![c](http://raw.githubusercontent.com/o/r/main/plain-http.png)',
        '![d](https://raw.githubusercontent.com@evil.example/x.png)',
        '![e](\\\\evil.example\\x.png)',
        '![f](//evil.example/x.png)',
        '![g](data:image/png;base64,AAAA)',
        '![h](https://192.168.1.1/admin.png)',
      ].join('\n')),
    ).toEqual([
      'https://raw.githubusercontent.com/o/r/HEAD/docs/a.png',
      'https://user-images.githubusercontent.com/1/b.png',
      'https://github.com/user-attachments/assets/abc-123',
      'https://raw.githubusercontent.com/o/r/HEAD/evil.example/x.png', // "//host" is read as a path of the repo, never as a host
    ]);
  });

  it('keeps the first usable picture of the README as media/gh-{id}.jpg and embeds it, fetched without the token', async () => {
    const github = fakeGithub([[star('Acme/Cool.Tool')]], { 'Acme/Cool.Tool': README }, { [DEMO]: new TextEncoder().encode('<html>not a picture</html>'), [SHOT]: PNG });
    const { vault, binaries } = fakeVault();
    const brain = fakeBrain();
    const ffmpeg = fakeFfmpeg();
    expect(await jobWith(vault, github, brain, { GITHUB_PAT: 'ghp_x' }, ffmpeg.exec).run()).toMatchObject({ ok: true, items: 1 });
    expect(binaries).toEqual([`${F}/media/gh-7.jpg`]);
    expect(brain.notes()[0]!.args.body).toContain('## Source\n\nhttps://github.com/Acme/Cool.Tool\n\n![[gh-7.jpg]]\n');
    expect(ffmpeg.runs).toHaveLength(1); // the page that is no picture never reaches ffmpeg
    const fetched = github.calls.filter((c) => !c.url.startsWith('https://api.github.com'));
    expect(fetched.map((c) => c.url)).toEqual([DEMO, SHOT]);
    expect(fetched.every((c) => c.headers.Authorization === undefined)).toBe(true);
    expect(await loadJson(path.join(stateDir, 'github-pictures-done.json'), [])).toEqual(['acme--cool.tool']);
    expect(await fs.readdir(path.join(stateDir, 'staging'))).toEqual([]); // nothing left behind
  });

  it('imports the repo without a picture when none can be had, and settles it only when the README truly offers none', async () => {
    // Nothing at these addresses is a picture: the repo is settled, a later run would find the same.
    const none = fakeGithub([[star('Acme/Cool.Tool')]], { 'Acme/Cool.Tool': README }, { [SHOT]: new TextEncoder().encode('<svg/>') });
    const brain = fakeBrain();
    expect(await jobWith(fakeVault().vault, none, brain).run()).toMatchObject({ ok: true, items: 1 });
    expect(brain.notes()[0]!.args.body).toContain('## Source\n\nhttps://github.com/Acme/Cool.Tool\n');
    expect(brain.notes()[0]!.args.body).not.toContain('![[');
    expect(await loadJson(path.join(stateDir, 'github-pictures-done.json'), [])).toEqual(['acme--cool.tool']);

    // ffmpeg refuses a real picture, or the host is down: imported all the same, and asked again later.
    const refused = fakeGithub([[star('c/c', undefined, 9)]], { 'c/c': '![x](x.png)' }, { 'https://raw.githubusercontent.com/c/c/HEAD/x.png': PNG });
    expect(await jobWith(fakeVault().vault, refused, fakeBrain(), {}, fakeFfmpeg(true).exec).run()).toMatchObject({ ok: true, items: 1 });
    const down = fakeGithub([[star('b/b', undefined, 8)]], { 'b/b': '![x](x.png)' }, { 'https://raw.githubusercontent.com/b/b/HEAD/x.png': 503 });
    expect(await jobWith(fakeVault().vault, down).run()).toMatchObject({ ok: true, items: 1 });
    expect(await loadJson(path.join(stateDir, 'github-pictures-done.json'), [])).toEqual(['acme--cool.tool']);
  });

  it('a converter that refuses every picture is reported, stops nothing, and leaves no repo marked as having none', async () => {
    const four = ['a', 'b', 'c', 'd'];
    const github = fakeGithub(
      [four.map((r, i) => star(`o/${r}`, undefined, i + 2))],
      Object.fromEntries(four.map((r) => [`o/${r}`, '![x](x.png)'])),
      Object.fromEntries(four.map((r) => [`https://raw.githubusercontent.com/o/${r}/HEAD/x.png`, PNG])),
    );
    const result = await jobWith(fakeVault({ [F]: four.map((r) => `2026-11-02_o--${r}.md`) }).vault, github, fakeBrain(), {}, fakeFfmpeg(true).exec).run();
    expect(result.message).toBe("pictures: 0 added, 4 left for later runs — last error: ffmpeg converted none of the README's pictures: ffmpeg exploded");
    expect(github.calls.filter((c) => c.url.endsWith('/readme'))).toHaveLength(4); // not a reason to stop: the next repo may convert
    expect(await loadJson(path.join(stateDir, 'github-pictures-done.json'), [])).toEqual([]);
  });

  it('gives an earlier note its picture once: file stored, embed appended through the brain, then never asked again', async () => {
    const note = `${F}/2026-11-02_acme--cool.tool.md`;
    const { vault, binaries } = fakeVault({ [F]: ['2026-11-02_acme--cool.tool.md', '2026-11-02_has--one.md'], [`${F}/Corbeille`]: ['2026-11-02_in--trash.md'] }, { [`${F}/2026-11-02_has--one.md`]: 'body\n\n![[gh-9.jpg]]\n' });
    const stars = [[star('Acme/Cool.Tool'), star('has/one', undefined, 9), star('in/trash', undefined, 10)]];
    const github = fakeGithub(stars, { 'Acme/Cool.Tool': README }, { [DEMO]: PNG });
    const brain = fakeBrain();
    const result = await jobWith(vault, github, brain).run();
    expect(result).toMatchObject({ ok: true, items: 0, message: 'pictures: 1 added' });
    expect(binaries).toEqual([`${F}/media/gh-7.jpg`]);
    expect(brain.calls).toEqual([{ name: 'append_to_note', args: { path: note, content: '\n![[gh-7.jpg]]\n' } }]);
    expect(claudeMock).not.toHaveBeenCalled();
    // The note that already embeds its picture costs no README; the trashed one is left alone.
    expect(github.calls.filter((c) => c.url.endsWith('/readme')).map((c) => c.url)).toEqual(['https://api.github.com/repos/Acme/Cool.Tool/readme']);
    expect(await loadJson(path.join(stateDir, 'github-pictures-done.json'), [])).toEqual(['acme--cool.tool', 'has--one']);

    const again = fakeGithub(stars, { 'Acme/Cool.Tool': README }, { [DEMO]: PNG });
    const quiet = await jobWith(vault, again, fakeBrain()).run();
    expect(quiet).toMatchObject({ ok: true, items: 0 });
    expect(quiet.message).toBeUndefined(); // every note settled: nothing to say
    expect(again.calls).toHaveLength(1); // the listing alone
  });

  it('spends on earlier notes only the READMEs the new stars left; a repo in trouble waits without holding back the others', async () => {
    const files = { [F]: ['2026-11-02_o--a.md', '2026-11-02_o--b.md'] };
    const stars = [[star('n/new', undefined, 1), star('o/a', undefined, 2), star('o/b', undefined, 3)]];
    // SCAN_AMOUNT 2, one new star: one README is left for the earlier notes.
    const one = fakeGithub(stars);
    await jobWith(fakeVault(files).vault, one, fakeBrain(), { SCAN_AMOUNT: '2' }).run();
    expect(one.calls.filter((c) => c.url.endsWith('/readme')).map((c) => new URL(c.url).pathname)).toEqual(['/repos/n/new/readme', '/repos/o/a/readme']);

    await fs.rm(path.join(stateDir, 'github-pictures-done.json'), { force: true });
    await fs.rm(path.join(stateDir, 'github-stars.json'), { force: true });
    const oneDown = fakeGithub([[star('o/a', undefined, 2), star('o/b', undefined, 3)]], { 'o/a': 500 });
    const result = await jobWith(fakeVault(files).vault, oneDown).run();
    expect(result).toMatchObject({ ok: true, items: 0 });
    expect(result.message).toMatch(/^pictures: 0 added, 1 repo\(s\) without a usable one, 1 left for later runs — last error: GitHub README failed \(500\)/);
    expect(await loadJson(path.join(stateDir, 'github-pictures-done.json'), [])).toEqual(['o--b']); // o/a is asked again next run

    // Three refusals in a row (a rate limit) end the pass: the fourth repo is not even asked.
    await fs.rm(path.join(stateDir, 'github-pictures-done.json'), { force: true });
    const four = ['a', 'b', 'c', 'd'];
    const limited = fakeGithub([four.map((r, i) => star(`o/${r}`, undefined, i + 2))], Object.fromEntries(four.map((r) => [`o/${r}`, 403])));
    const stopped = await jobWith(fakeVault({ [F]: four.map((r) => `2026-11-02_o--${r}.md`) }).vault, limited).run();
    expect(limited.calls.filter((c) => c.url.endsWith('/readme'))).toHaveLength(3);
    expect(stopped.message).toMatch(/^pictures: 0 added, 4 left for later runs — last error: GitHub README failed \(403\)/);
  });

  it('fails before listing anything when no BRAIN_MCP is configured', async () => {
    const github = fakeGithub([[star('a/a')]]);
    await expect(jobWith(fakeVault().vault, github, fakeBrain(), { BRAIN_MCP_TOKEN: '' }).run()).rejects.toThrow(/BRAIN_MCP_/);
    expect(github.calls).toEqual([]);
  });
});
