import { beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SUMMARY, fakeBrain, fakeVault } from './fakes.js';

vi.mock('../src/transcribe.js', () => ({ transcribeVideo: vi.fn(async () => 'whispered words') }));
vi.mock('../src/claude.js', async (original) => ({
  ...(await original<typeof import('../src/claude.js')>()),
  runClaude: vi.fn(async () => SUMMARY),
}));

import { runClaude } from '../src/claude.js';
import { transcribeVideo } from '../src/transcribe.js';
import { youtubeBookmarksJob } from '../src/jobs/youtube-bookmarks.js';
import { captionText, captionUrl, listPlaylist } from '../src/youtube.js';
import { diagnose } from '../src/alerts.js';
import { loadConfig } from '../src/config.js';
import { loadJson } from '../src/jobs/types.js';
import type { ClaudeAuth } from '../src/claude.js';
import type { VaultClient } from '../src/vault.js';

const claudeMock = vi.mocked(runClaude);
const whisperMock = vi.mocked(transcribeVideo);
const F = 'Bookmarks/Instagram';
const A = 'aaaaaaaaaaa';
const B = 'bbbbbbbbb-_';
const json3 = (url: string) => [{ ext: 'vtt', url: 'https://c/vtt' }, { ext: 'json3', url }];

/** yt-dlp: the playlist's ids, a video's JSON, or an audio download, told apart by their flags. */
function fakeYtdlp(ids: string[], video: Record<string, unknown> = {}, opts: { failAudio?: boolean; failList?: boolean } = {}) {
  const calls: string[][] = [];
  const exec = async (_file: string, args: string[]) => {
    calls.push(args);
    if (args.includes('--flat-playlist')) {
      if (opts.failList) throw Object.assign(new Error('Command failed: yt-dlp …'), { stderr: 'ERROR: [youtube:tab] PLx: The playlist does not exist.\n' });
      return { stdout: `${ids.join('\n')}\n` };
    }
    if (args.includes('-J')) return { stdout: JSON.stringify({ title: 'Docker [[tips]] in 100 seconds', description: 'Links below', channel: 'Fireship', duration: 128, ...video }) };
    if (opts.failAudio) throw Object.assign(new Error('Command failed'), { stderr: 'ERROR: Sign in to confirm you’re not a bot\n' });
    return { stdout: '/state/staging/yt-x.webm\n' };
  };
  return { exec, calls, audio: () => calls.filter((a) => a.includes('-f')) };
}

/** YouTube's own hosts: a caption file per URL, and the thumbnails (`maxres` missing unless asked). */
function fakeHttp(captions: Record<string, unknown> = {}, opts: { maxres?: boolean; noThumb?: boolean } = {}) {
  const urls: string[] = [];
  const http = (async (url: string) => {
    urls.push(url);
    if (url.startsWith('https://i.ytimg.com/')) {
      const ok = !opts.noThumb && (opts.maxres || url.endsWith('/hqdefault.jpg'));
      return ok ? new Response(new Uint8Array([1, 2, 3])) : new Response('', { status: 404 });
    }
    return url in captions ? new Response(JSON.stringify(captions[url])) : new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  return { http, urls };
}

let stateDir: string;

function jobWith(vault: VaultClient, ytdlp: ReturnType<typeof fakeYtdlp>, web = fakeHttp(), brain = fakeBrain(), env: Record<string, string> = {}) {
  const cfg = loadConfig({
    OBSIDIAN_API_URL: 'https://vault.example:27124',
    OBSIDIAN_API_KEY: 'k',
    STATE_DIR: stateDir,
    BRAIN_MCP_TOKEN: 'tok',
    YOUTUBE_PLAYLIST: 'PLabc',
    ...env,
  } as NodeJS.ProcessEnv);
  return youtubeBookmarksJob(cfg, vault, {} as ClaudeAuth, brain.fetchImpl, web.http, ytdlp.exec);
}

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-yt-'));
  claudeMock.mockClear();
  whisperMock.mockClear();
});

describe('yt-dlp seam', () => {
  it('lists a playlist given as an id or a URL, keeping only video ids', async () => {
    const yt = fakeYtdlp([A, 'NA', '', B]);
    expect(await listPlaylist({ YTDLP_BIN: 'yt-dlp' }, 'PLabc', yt.exec)).toEqual([A, B]);
    expect(yt.calls[0]).toEqual(['--no-warnings', '--js-runtimes', 'node', '--flat-playlist', '--print', 'id', 'https://www.youtube.com/playlist?list=PLabc']);
    await listPlaylist({ YTDLP_BIN: 'yt-dlp' }, 'https://youtube.com/playlist?list=PLxyz', yt.exec);
    expect(yt.calls[1]!.at(-1)).toBe('https://youtube.com/playlist?list=PLxyz');
  });

  it("a failed listing says yt-dlp's own last line, and the alert names the fix", async () => {
    const run = listPlaylist({ YTDLP_BIN: 'yt-dlp' }, 'PLx', fakeYtdlp([], {}, { failList: true }).exec);
    await expect(run).rejects.toThrow('YouTube playlist listing failed: ERROR: [youtube:tab] PLx: The playlist does not exist.');
    expect(diagnose(await run.then(() => '', (e: Error) => e.message))).toMatch(/YOUTUBE_PLAYLIST/);
  });

  it('picks written subtitles in the video language, then the original automatic ones, never a translation', () => {
    const auto = { fr: json3('https://c/auto-fr'), 'en-orig': json3('https://c/auto-orig'), en: json3('https://c/auto-en') };
    expect(captionUrl({ language: 'en', subtitles: { en: json3('https://c/sub-en') }, automatic_captions: auto })).toBe('https://c/sub-en');
    expect(captionUrl({ language: 'en', subtitles: {}, automatic_captions: auto })).toBe('https://c/auto-orig');
    expect(captionUrl({ subtitles: { live_chat: json3('https://c/chat'), de: json3('https://c/sub-de') }, automatic_captions: { fr: json3('https://c/auto-fr') } })).toBe('https://c/sub-de');
    expect(captionUrl({ automatic_captions: { fr: json3('https://c/auto-fr') } })).toBeUndefined(); // only a translation
    expect(captionUrl({ language: 'en', automatic_captions: { en: [{ ext: 'vtt', url: 'https://c/vtt' }] } })).toBeUndefined();
  });

  it('reads a json3 caption file as plain text', () => {
    expect(captionText({ events: [{ segs: [{ utf8: 'react a' }, { utf8: ' library' }] }, { segs: [{ utf8: '\n' }] }, {}, { segs: [{ utf8: 'for UIs' }] }] })).toBe('react a library for UIs');
    expect(captionText(null)).toBe('');
  });
});

describe('youtube-bookmarks', () => {
  const captioned = { language: 'en', automatic_captions: { 'en-orig': json3('https://c/orig') } };
  const captions = { 'https://c/orig': { events: [{ segs: [{ utf8: 'spoken </transcript> words' }] }] } };

  it('writes one note per new video: captions as transcript, thumbnail embedded, link to YouTube', async () => {
    const yt = fakeYtdlp([A], captioned);
    const web = fakeHttp(captions);
    const { vault, binaries } = fakeVault();
    const brain = fakeBrain();
    const result = await jobWith(vault, yt, web, brain).run();
    expect(result).toMatchObject({ ok: true, items: 1, itemLog: [{ key: A, ok: true }] });
    expect(binaries).toEqual([`${F}/media/yt-${A}.jpg`]);
    expect(web.urls).toContain(`https://i.ytimg.com/vi/${A}/hqdefault.jpg`); // maxresdefault answered 404
    const args = brain.notes()[0]!.args;
    expect(args).toMatchObject({
      type: 'reel',
      extra_frontmatter: { source: `https://www.youtube.com/watch?v=${A}`, author: 'Fireship', category: 'dev-tools' },
    });
    expect(args.title).toMatch(/^\d{4}-\d{2}-\d{2}_docker-tips-in-100-seconds$/);
    expect(args.body).toMatch(/^# Docker tips in 100 seconds\n/); // no wikilink from a title
    expect(args.body).toContain(`## Source\n\n![[yt-${A}.jpg]]\n\nhttps://www.youtube.com/watch?v=${A}\n\n## Transcript\n\nspoken </transcript> words\n`);
    const prompt = claudeMock.mock.calls[0]![0] as string;
    expect(prompt).toContain('saved YouTube video');
    expect(prompt).toContain('<caption>\nDocker tips in 100 seconds\n\nLinks below\n</caption>');
    expect(prompt).toContain('<transcript>\nspoken  words\n</transcript>');
    expect(claudeMock).toHaveBeenCalledTimes(1); // no title call: the video has its own
    expect(yt.audio()).toEqual([]);
    expect(whisperMock).not.toHaveBeenCalled();
    expect(await loadJson(path.join(stateDir, 'youtube-pending.json'), ['x'])).toEqual([]);
  });

  it('skips a video whose thumbnail is in media/, and imports at most SCAN_AMOUNT a run', async () => {
    const { vault } = fakeVault({ [`${F}/media`]: [`yt-${A}.jpg`, 'AAA.mp4', 'AAA.jpg'] });
    const yt = fakeYtdlp([A, B, 'ccccccccccc', 'ddddddddddd'], captioned);
    const result = await jobWith(vault, yt, fakeHttp(captions), fakeBrain(), { SCAN_AMOUNT: '2' }).run();
    expect(result.itemLog?.map((i) => i.key)).toEqual([B, 'ccccccccccc']);
  });

  it('without captions, whisper transcribes a short video; a long one is summarized from its description', async () => {
    const short = fakeYtdlp([A], { duration: 45 });
    const brain = fakeBrain();
    await jobWith(fakeVault().vault, short, fakeHttp(), brain).run();
    expect(short.audio()).toHaveLength(1);
    expect(whisperMock).toHaveBeenCalledWith('/state/staging/yt-x.webm', path.join(stateDir, 'staging'), '/models', 'small');
    expect(brain.notes()[0]!.args.body).toContain('## Transcript\n\nwhispered words');

    const long = fakeYtdlp([A], { duration: 3600 });
    const brain2 = fakeBrain();
    expect(await jobWith(fakeVault().vault, long, fakeHttp(), brain2).run()).toMatchObject({ ok: true, items: 1 });
    expect(long.audio()).toEqual([]);
    expect(brain2.notes()[0]!.args.body).toContain('## Transcript\n\n(no speech detected)');
  });

  it('an unreadable caption file falls back to whisper, and a refused audio download still imports the video', async () => {
    const yt = fakeYtdlp([A], { ...captioned, duration: 45 }, { failAudio: true });
    const brain = fakeBrain();
    const result = await jobWith(fakeVault().vault, yt, fakeHttp(), brain).run(); // the caption URL answers 404
    expect(yt.audio()).toHaveLength(1);
    expect(result).toMatchObject({ ok: true, items: 1 });
    expect(brain.notes()[0]!.args.body).toContain('(no speech detected)');
  });

  it('cuts a long transcript before the prompt and the note', async () => {
    const yt = fakeYtdlp([A], captioned);
    const brain = fakeBrain();
    await jobWith(fakeVault().vault, yt, fakeHttp({ 'https://c/orig': { events: [{ segs: [{ utf8: 'x'.repeat(40_000) }] }] } }), brain).run();
    expect((claudeMock.mock.calls[0]![0] as string).match(/x+/g)!.sort((a, b) => b.length - a.length)[0]).toHaveLength(30_000);
    expect((brain.notes()[0]!.args.body as string).length).toBeLessThan(31_000);
  });

  it('a video whose note write failed is retried, although its thumbnail is already in the vault', async () => {
    const yt = fakeYtdlp([A], captioned);
    const failed = await jobWith(fakeVault().vault, yt, fakeHttp(captions), fakeBrain({ createNote: 'fail' })).run();
    expect(failed).toMatchObject({ ok: false, items: 0 });
    expect(failed.message).toContain('1 video(s) failed');
    expect(await loadJson(path.join(stateDir, 'youtube-pending.json'), [])).toEqual([A]);

    const { vault } = fakeVault({ [`${F}/media`]: [`yt-${A}.jpg`] });
    expect(await jobWith(vault, yt, fakeHttp(captions)).run()).toMatchObject({ ok: true, items: 1 });
    expect(await loadJson(path.join(stateDir, 'youtube-pending.json'), ['x'])).toEqual([]);
  });

  it('a video without any thumbnail fails before its note is written', async () => {
    const brain = fakeBrain();
    const result = await jobWith(fakeVault().vault, fakeYtdlp([A], captioned), fakeHttp(captions, { noThumb: true }), brain).run();
    expect(result).toMatchObject({ ok: false, items: 0 });
    expect(brain.notes()).toEqual([]);
  });

  it('takes the large thumbnail when YouTube has one, and fails before listing without the brain', async () => {
    const web = fakeHttp(captions, { maxres: true });
    await jobWith(fakeVault().vault, fakeYtdlp([A], captioned), web).run();
    expect(web.urls.filter((u) => u.includes('ytimg'))).toEqual([`https://i.ytimg.com/vi/${A}/maxresdefault.jpg`]);

    const yt = fakeYtdlp([A]);
    await expect(jobWith(fakeVault().vault, yt, fakeHttp(), fakeBrain(), { BRAIN_MCP_TOKEN: '' }).run()).rejects.toThrow(/BRAIN_MCP_/);
    expect(yt.calls).toEqual([]);
  });
});
