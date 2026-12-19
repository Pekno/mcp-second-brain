import { beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { SUMMARY, fakeBrain, fakeVault } from './fakes.js';

vi.mock('../src/ig.js', async (original) => ({
  ...(await original<typeof import('../src/ig.js')>()),
  reelCaption: vi.fn(async () => 'the caption'),
}));
vi.mock('../src/transcribe.js', () => ({ transcribeVideo: vi.fn(async () => 'heard again, with enough words this time to count as speech') }));
vi.mock('../src/claude.js', async (original) => ({
  ...(await original<typeof import('../src/claude.js')>()),
  runClaude: vi.fn(async () => SUMMARY),
}));

import { ClaudeAuth, runClaude } from '../src/claude.js';
import { reelCaption } from '../src/ig.js';
import { transcribeVideo } from '../src/transcribe.js';
import { buildDashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';
import { RunnerDb } from '../src/db.js';
import { JobScheduler } from '../src/scheduler.js';
import { instagramBookmarksJob } from '../src/jobs/instagram-bookmarks.js';
import { youtubeBookmarksJob } from '../src/jobs/youtube-bookmarks.js';
import { githubStarsJob } from '../src/jobs/github-stars.js';
import { veilleReingestJob } from '../src/jobs/veille-reingest.js';

const claudeMock = vi.mocked(runClaude);
const F = 'Bookmarks/Instagram';
const VIDEO = 'aaaaaaaaaaa';
const YT = `${F}/2026-11-01_a-video.md`;
const GH = `${F}/2026-11-02_acme--tool.md`;
const IG = `${F}/2026-11-03_a-reel.md`;

const reel = (source: string, body = '# Old\n\nold summary\n', type = 'reel') => ({ frontmatter: { type, source, saved: '2026-11-01' }, body });
const NOTES = {
  [YT]: reel(`https://www.youtube.com/watch?v=${VIDEO}`),
  [GH]: reel('https://github.com/acme/tool', '# acme/tool\n\n## Source\n\nhttps://github.com/acme/tool\n\n![[gh-7.jpg]]\n'),
  [IG]: reel('https://www.instagram.com/reel/DYh3sFeotZD/'),
};

/** yt-dlp answers a video's JSON; YouTube's caption host and GitHub's API share one fake. */
const ytdlp = async (_file: string, args: string[]) => ({
  stdout: args.includes('-J')
    ? JSON.stringify({ title: 'A video', description: 'Links', channel: 'Fireship', duration: 128, language: 'en', automatic_captions: { 'en-orig': [{ ext: 'json3', url: 'https://c/orig' }] } })
    : '',
});
const REPO = { id: 7, full_name: 'acme/tool', html_url: 'https://github.com/acme/tool', description: 'A handy tool', stargazers_count: 42, owner: { login: 'acme' } };
const web = (async (url: string) => {
  if (url === 'https://c/orig') return new Response(JSON.stringify({ events: [{ segs: [{ utf8: 'said in full' }] }] }));
  if (url === 'https://api.github.com/repos/acme/tool') return new Response(JSON.stringify(REPO));
  if (url === 'https://api.github.com/repos/acme/tool/readme') return new Response('Install it');
  return new Response('', { status: 404 });
}) as unknown as typeof fetch;

let stateDir: string;

function jobWith(brain: ReturnType<typeof fakeBrain>, vault = fakeVault()) {
  const cfg = loadConfig({ OBSIDIAN_API_URL: 'https://vault.example:27124', OBSIDIAN_API_KEY: 'k', STATE_DIR: stateDir, BRAIN_MCP_TOKEN: 'tok' } as NodeJS.ProcessEnv);
  const auth = {} as ClaudeAuth;
  const sources = [
    instagramBookmarksJob(cfg, vault.vault, auth, brain.fetchImpl),
    youtubeBookmarksJob(cfg, vault.vault, auth, brain.fetchImpl, web, ytdlp),
    githubStarsJob(cfg, vault.vault, auth, brain.fetchImpl, web),
  ];
  return { job: veilleReingestJob(cfg, vault.vault, auth, sources, brain.fetchImpl), vault };
}
const updates = (brain: ReturnType<typeof fakeBrain>) => brain.calls.filter((c) => c.name === 'update_note').map((c) => c.args);

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-again-'));
  claudeMock.mockClear();
});

describe('veille-reingest', () => {
  it('does a YouTube note again from YouTube and rewrites it in place', async () => {
    const brain = fakeBrain({ read: NOTES, topicTags: ['bookmarks'] });
    const { job, vault } = jobWith(brain);
    job.request(YT);
    job.request(YT); // asked twice before the run: done once
    expect(await job.run()).toMatchObject({ ok: true, items: 1, notes: [YT], itemLog: [{ key: YT, ok: true }] });
    const [update] = updates(brain);
    expect(update).toMatchObject({ path: YT, frontmatter_patch: { tags: ['bookmarks', 'one', 'two', 'three'], category: 'dev-tools' } });
    expect(update!.frontmatter_patch).not.toHaveProperty('domain'); // no topic picked: the note's links stay
    expect(update!.body).toBe(
      `# A video\n\n**A thing.**\n\n## Ideas & actions\n\n- Try it\n\n## Source\n\n![[yt-${VIDEO}.jpg]]\n\nhttps://www.youtube.com/watch?v=${VIDEO}\n\n## Transcript\n\nsaid in full\n`,
    );
    expect(claudeMock.mock.calls[0]![0]).toContain('<transcript>\nsaid in full\n</transcript>');
    expect(brain.notes()).toEqual([]); // no second note
    expect(vault.binaries).toEqual([]); // the thumbnail is the one already there
    expect(await job.run()).toMatchObject({ ok: true, items: 0 }); // nothing left to do
  });

  it('does a repository again from GitHub, keeping the picture its note embeds', async () => {
    const brain = fakeBrain({ read: NOTES });
    const { job } = jobWith(brain);
    job.request(GH);
    expect(await job.run()).toMatchObject({ ok: true, items: 1 });
    expect(updates(brain)[0]!.body).toMatch(/^# acme\/tool\n\n\*\*A thing\.\*\*[\s\S]*## Source\n\nhttps:\/\/github\.com\/acme\/tool\n\n!\[\[gh-7\.jpg\]\]\n$/);
    expect(claudeMock.mock.calls[0]![0]).toContain('<readme>\nInstall it\n</readme>');
  });

  it('does a reel again: caption from Instagram, the video from the vault', async () => {
    const brain = fakeBrain({ read: NOTES });
    const { job } = jobWith(brain);
    job.request(IG);
    expect(await job.run()).toMatchObject({ ok: true, items: 1 });
    expect(vi.mocked(reelCaption).mock.calls[0]![1]).toBe('DYh3sFeotZD');
    const staged = path.join(stateDir, 'staging', 'again-DYh3sFeotZD.mp4');
    expect(vi.mocked(transcribeVideo).mock.calls.at(-1)![0]).toBe(staged);
    await expect(fs.access(staged)).rejects.toThrow(); // the staged copy is removed
    expect(claudeMock.mock.calls[0]![0]).toContain('<caption>\nthe caption\n</caption>');
    expect(updates(brain)[0]!.body).toContain('## Source\n\n![[DYh3sFeotZD.mp4]]\n\n## Transcript\n\nheard again, with enough words this time to count as speech\n');
  });

  it('refuses what is not a veille note of a known source, and goes on with the next one', async () => {
    const brain = fakeBrain({
      read: {
        ...NOTES,
        'Finance/Budget.md': reel('https://github.com/acme/tool', 'private figures', 'note'),
        [`${F}/odd.md`]: reel('https://example.org/watch?v=x'),
        [`${F}/gone.md`]: reel('https://github.com/acme/deleted'),
      },
    });
    const { job } = jobWith(brain);
    for (const p of ['Finance/Budget.md', `${F}/odd.md`, `${F}/gone.md`, '_Private/x.md', GH]) job.request(p);
    const result = await job.run();
    expect(result).toMatchObject({ ok: false, items: 1, notes: [GH] });
    expect(result.itemLog!.map((i) => i.error)).toEqual([
      'not a veille note',
      "no import job wrote this note's source (https://example.org/watch?v=x)",
      'GitHub repository acme/deleted not found (deleted or made private)',
      'brain get_note failed (not_found): no such note',
      undefined,
    ]);
    expect(updates(brain).map((u) => u.path)).toEqual([GH]); // only the good one was written
  });
});

describe('POST /veille/reingest', () => {
  it('queues the note and starts the job; refuses a body without a note path', async () => {
    const cfg = loadConfig({ OBSIDIAN_API_URL: 'https://v.example:27124', OBSIDIAN_API_KEY: 'k', STATE_DIR: stateDir } as NodeJS.ProcessEnv);
    const db = new RunnerDb(path.join(stateDir, 'runner.db'));
    const scheduler = new JobScheduler(db, {});
    const asked: string[] = [];
    const ran = vi.fn(async () => ({ ok: true, items: 0 }));
    const job = { id: 'veille-reingest', intervalMinutes: 0, jitterMinutes: 0, manual: true, request: (p: string) => void asked.push(p), run: ran };
    scheduler.register(job);
    const server = buildDashboard(cfg, new ClaudeAuth(stateDir), scheduler, db, fetch, job).listen(0);
    const post = (body: unknown) =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/veille/reingest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const res = await post({ path: YT });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ started: true });
      expect(asked).toEqual([YT]);
      expect(ran).toHaveBeenCalledTimes(1);
      for (const bad of [{}, { path: '' }, { path: 'Bookmarks/Instagram/media/a.mp4' }, { path: 5 }]) expect((await post(bad)).status).toBe(400);
      expect(asked).toEqual([YT]);
    } finally {
      server.close();
    }
  });
});
