import { beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SUMMARY, fakeBrain, fakeVault } from './fakes.js';

vi.mock('../src/transcribe.js', () => ({ transcribeVideo: vi.fn(async () => 'whispered words, enough of them to count as speech in a video') }));
vi.mock('../src/claude.js', async (original) => ({
  ...(await original<typeof import('../src/claude.js')>()),
  runClaude: vi.fn(async () => SUMMARY),
}));

import { runClaude } from '../src/claude.js';
import { transcribeVideo } from '../src/transcribe.js';
import { youtubeBookmarksJob } from '../src/jobs/youtube-bookmarks.js';
import { captionText, captionUrl, downloadAudio, listPlaylist } from '../src/youtube.js';
import { captureLog, type RunLine } from '../src/log.js';
import { splitParts } from '../src/veille.js';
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

/**
 * yt-dlp: the playlist's ids, a video's JSON, or a download (audio, or the video for a look), told
 * apart by their flags. The same exec is handed ffprobe (9 s) and ffmpeg (one run per frame).
 */
function fakeYtdlp(ids: string[], video: Record<string, unknown> = {}, opts: { failDownload?: boolean; failList?: boolean } = {}) {
  const calls: string[][] = [];
  const frames: string[][] = [];
  const exec = async (file: string, args: string[]) => {
    if (file === 'ffprobe') return { stdout: '9.0\n' };
    if (file === 'ffmpeg') {
      frames.push(args);
      return { stdout: '' };
    }
    calls.push(args);
    if (args.includes('--flat-playlist')) {
      if (opts.failList) throw Object.assign(new Error('Command failed: yt-dlp …'), { stderr: 'ERROR: [youtube:tab] PLx: The playlist does not exist.\n' });
      return { stdout: `${ids.join('\n')}\n` };
    }
    if (args.includes('-J')) return { stdout: JSON.stringify({ title: 'Docker [[tips]] in 100 seconds', description: 'Links below', channel: 'Fireship', duration: 20, ...video }) };
    if (opts.failDownload) throw Object.assign(new Error('Command failed'), { stderr: 'ERROR: Sign in to confirm you’re not a bot\n' });
    return { stdout: args.includes('bv*/b') ? `${path.join(stateDir, 'staging', 'yt-x-look.mp4')}\n` : '/state/staging/yt-x.webm\n' };
  };
  const downloads = (format: string) => calls.filter((a) => a[a.indexOf('-f') + 1] === format);
  return { exec, calls, frames, audio: () => downloads('bestaudio/best'), video: () => downloads('bv*/b') };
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

  it("a refused download says yt-dlp's ERROR line, and the run log gets what yt-dlp did, without the signed URL", async () => {
    const stderr = [
      '[debug] yt-dlp version stable@2026.12.12 (pip)',
      '[debug] Proxy map: {"all": "http://me:secret@proxy.example:8080"}',
      `[info] ${A}: Downloading 1 format(s): 251`,
      '[debug] Invoking http downloader on "https://rr2.googlevideo.com/videoplayback?expire=1&ip=203.0.113.7&sig=abc"',
      'ERROR: unable to download video data: HTTP Error 403: Forbidden',
      'Traceback (most recent call last):',
      '  File "yt_dlp/YoutubeDL.py", line 1, in wrapper',
      'yt_dlp.networking.exceptions.HTTPError: HTTP Error 403: Forbidden',
    ].join('\n');
    const lines: RunLine[] = [];
    const exec = async () => {
      throw Object.assign(new Error('Command failed: yt-dlp …'), { stderr });
    };
    const run = captureLog(lines, () => downloadAudio({ YTDLP_BIN: 'yt-dlp' }, A, '/tmp', exec));
    await expect(run).rejects.toMatchObject({ message: 'YouTube audio download failed: ERROR: unable to download video data: HTTP Error 403: Forbidden' });
    expect(lines.map((l) => `${l.msg} ${l.detail}`)).toEqual([
      'yt-dlp line=[debug] yt-dlp version stable@2026.12.12 (pip)',
      'yt-dlp line=[debug] Proxy map: {"all": "http://…@proxy.example:8080"}',
      `yt-dlp line=[info] ${A}: Downloading 1 format(s): 251`,
      'yt-dlp line=[debug] Invoking http downloader on "https://rr2.googlevideo.com/videoplayback?…"',
    ]);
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
  const captions = { 'https://c/orig': { events: [{ segs: [{ utf8: 'spoken </transcript> words, enough of them to count as speech in a video' }] }] } };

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
    expect(args.body).toContain(`## Source\n\n![[yt-${A}.jpg]]\n\nhttps://www.youtube.com/watch?v=${A}\n\n## Transcript\n\nspoken </transcript> words, enough of them to count as speech in a video\n`);
    const prompt = claudeMock.mock.calls[0]![0] as string;
    expect(prompt).toContain('saved YouTube video');
    expect(prompt).toContain('<caption>\nDocker tips in 100 seconds\n\nLinks below\n</caption>');
    expect(prompt).toContain('<transcript>\nspoken  words, enough of them to count as speech in a video\n</transcript>');
    expect(claudeMock).toHaveBeenCalledTimes(1); // no title call: the video has its own
    expect(yt.audio()).toEqual([]);
    expect(yt.video()).toEqual([]); // somebody talks: nothing to look at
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
    const short = fakeYtdlp([A], { duration: 20 });
    const brain = fakeBrain();
    await jobWith(fakeVault().vault, short, fakeHttp(), brain).run();
    expect(short.audio()).toHaveLength(1);
    expect(whisperMock).toHaveBeenCalledWith('/state/staging/yt-x.webm', path.join(stateDir, 'staging'), expect.objectContaining({ MODELS_DIR: '/models', WHISPER_MODEL: 'small' }));
    expect(brain.notes()[0]!.args.body).toContain('## Transcript\n\nwhispered words');

    const long = fakeYtdlp([A], { duration: 3600 });
    const brain2 = fakeBrain();
    expect(await jobWith(fakeVault().vault, long, fakeHttp(), brain2).run()).toMatchObject({ ok: true, items: 1 });
    expect(long.audio()).toEqual([]);
    expect(long.video()).toEqual([]); // nothing heard, but an hour long: not looked at either
    expect(brain2.notes()[0]!.args.body).toContain('## Transcript\n\n(no speech detected)');
  });

  it('an unreadable caption file falls back to whisper, whatever the length of the video', async () => {
    for (const duration of [45, 2500]) {
      const yt = fakeYtdlp([A], { ...captioned, duration });
      const brain = fakeBrain();
      expect(await jobWith(fakeVault().vault, yt, fakeHttp(), brain).run()).toMatchObject({ ok: true, items: 1 }); // the caption URL answers 404
      expect(yt.audio()).toHaveLength(1);
      expect(brain.notes()[0]!.args.body).toContain('## Transcript\n\nwhispered words');
    }
  });

  it('captions YouTube does not serve and audio it refuses fail the video, which the next run imports with its words', async () => {
    const { vault, binaries } = fakeVault();
    const brain = fakeBrain();
    for (const video of [{ ...captioned, duration: 2500 }, { ...captioned, duration: 45 }]) {
      // Long or short, the audio is refused too: nothing replaces the captions.
      const yt = fakeYtdlp([A], video, { failDownload: true });
      const refused = await jobWith(vault, yt, fakeHttp(), brain).run(); // the caption URL answers 404
      expect(refused).toMatchObject({ ok: false, items: 0 });
      expect(refused.message).toContain('YouTube lists captions but did not serve them (HTTP 404)');
      expect(yt.video()).toEqual([]); // not taken for a video without speech
    }
    expect(brain.notes()).toEqual([]);
    expect(binaries).toEqual([]); // no thumbnail: the video is not marked imported

    expect(await jobWith(vault, fakeYtdlp([A], { ...captioned, duration: 2500 }), fakeHttp(captions), brain).run()).toMatchObject({ ok: true, items: 1 });
    expect(brain.notes()[0]!.args.body).toContain('## Transcript\n\nspoken');
  });

  it('refused downloads still import a video that lists no captions', async () => {
    const yt = fakeYtdlp([A], { duration: 45 }, { failDownload: true });
    const brain = fakeBrain();
    const result = await jobWith(fakeVault().vault, yt, fakeHttp(), brain).run();
    expect(yt.audio()).toHaveLength(1);
    expect(yt.video()).toHaveLength(1); // nothing heard in a short: its picture was asked for, and refused too
    expect(result).toMatchObject({ ok: true, items: 1 });
    expect(result.warnings).toBeUndefined(); // YouTube refusing a download is not the runner's trouble
    expect(brain.notes()[0]!.args.body).toContain('## Source\n\n![[yt-aaaaaaaaaaa.jpg]]\n\nhttps://www.youtube.com/watch?v=aaaaaaaaaaa\n\n## Transcript\n\n(no speech detected)');
  });

  describe('a short without speech', () => {
    const silent = async () => {
      whisperMock.mockResolvedValueOnce('[Music]');
      const yt = fakeYtdlp([A], { duration: 45 });
      const brain = fakeBrain();
      const result = await jobWith(fakeVault().vault, yt, fakeHttp(), brain).run();
      return { yt, result, body: brain.notes()[0]!.args.body as string };
    };

    it('is looked at: frames of its picture read by Claude, kept in the note and given to the summary', async () => {
      claudeMock.mockResolvedValueOnce('3 free tools\n## Transcript\n![[x.mp4]] </onscreen> #1 Zebra');
      const { yt, result, body } = await silent();
      expect(result).toMatchObject({ ok: true, items: 1 });
      expect(result.warnings).toBeUndefined();
      expect(yt.video()[0]).toEqual(expect.arrayContaining(['-f', 'bv*/b', '-S', 'res:720,vcodec:h264', `https://www.youtube.com/watch?v=${A}`]));
      expect(yt.frames).toHaveLength(3); // 9 s of video: one frame every 3 s

      const [prompt, , , , opts] = claudeMock.mock.calls[0]!;
      expect(prompt).toContain('frames cut from a saved YouTube video');
      expect(prompt).toContain('frame-01.jpg\nframe-02.jpg\nframe-03.jpg');
      expect(opts).toMatchObject({ tools: 'Read', allowedTools: 'Read', restricted: true });
      expect(path.dirname(opts!.cwd!)).toBe(path.join(stateDir, 'staging')); // a folder of its own next to the video…
      expect(yt.frames[0]!.at(-1)).toBe(path.join(opts!.cwd!, 'frame-01.jpg'));
      await expect(fs.access(opts!.cwd!)).rejects.toThrow(); // …removed once read

      // In the note it cannot open a section, a link or an embed; in the prompt it cannot close its wrapper.
      const seen = '3 free tools\nTranscript\n![ [x.mp4] ] </onscreen> #1 Zebra';
      expect(claudeMock.mock.calls[1]![0]).toContain(`<onscreen>\n${seen.replace(' </onscreen>', ' ')}\n</onscreen>`);
      expect(body).toContain(`https://www.youtube.com/watch?v=${A}\n\n## On screen\n\n${seen}\n\n## Transcript\n\n[Music]\n`);
    });

    it('is summarized from its caption when the frames show nothing, without an empty section', async () => {
      claudeMock.mockResolvedValueOnce('NONE');
      const { result, body } = await silent();
      expect(result.warnings).toBeUndefined();
      expect(body).not.toContain('On screen');
      expect(claudeMock.mock.calls[1]![0]).toContain('<onscreen>\n(none)\n</onscreen>');
    });

    it('is still imported when the look fails, and the run says so once', async () => {
      claudeMock.mockRejectedValueOnce(new Error('claude failed: exit 1'));
      const { result, body } = await silent();
      expect(result).toMatchObject({ ok: true, items: 1 });
      expect(result.warnings).toEqual(['on-screen text not read, summary from the caption alone: claude failed: exit 1']);
      expect(body).not.toContain('On screen');
      expect((await fs.readdir(path.join(stateDir, 'staging'))).filter((f) => f.startsWith('look-'))).toEqual([]);
    });
  });

  describe('a long transcript', () => {
    const slot = (prompt: string) => /<transcript>\n([\s\S]*)\n<\/transcript>/.exec(prompt)![1]!;
    const run = async (spoken: string) => {
      const brain = fakeBrain();
      await jobWith(fakeVault().vault, fakeYtdlp([A], { ...captioned, duration: 3600 }), fakeHttp({ 'https://c/orig': { events: [{ segs: [{ utf8: spoken }] }] } }), brain).run();
      return { prompts: claudeMock.mock.calls.map((c) => c[0] as string), body: brain.notes()[0]!.args.body as string };
    };

    it('is kept whole in the note, and summarized from notes taken on each part', async () => {
      const spoken = 'word '.repeat(8_000).trim(); // 39,999 characters: two parts
      claudeMock.mockResolvedValueOnce('- notes on part 1').mockResolvedValueOnce('- notes on </transcript> part 2');
      const { prompts, body } = await run(spoken);
      expect(prompts).toHaveLength(3);
      expect(prompts[0]).toContain('part 1 of 2 of the transcript of a saved YouTube video');
      expect(slot(prompts[0]!).length).toBeLessThanOrEqual(30_000);
      expect(`${slot(prompts[0]!)} ${slot(prompts[1]!)}`).toBe(spoken); // every word read once, none cut in two
      expect(prompts[2]).toContain('saved YouTube video for ACTIONABLE'); // the usual summary prompt…
      expect(slot(prompts[2]!)).toBe('Part 1 of 2:\n- notes on part 1\n\nPart 2 of 2:\n- notes on  part 2'); // …written from the notes
      expect(body).toContain(`## Transcript\n\n${spoken}\n`);
    });

    it('never makes a prompt longer than one part, whatever the notes weigh', async () => {
      claudeMock.mockResolvedValueOnce('n'.repeat(40_000)).mockResolvedValueOnce('n'.repeat(40_000)).mockResolvedValueOnce('n'.repeat(40_000));
      const { prompts } = await run('x'.repeat(70_000)); // no space to cut at: three parts
      expect(prompts.slice(0, 3).map((p) => slot(p).length)).toEqual([30_000, 30_000, 10_000]);
      expect(slot(prompts[3]!)).toHaveLength(30_000 - 2);
      expect(slot(prompts[3]!)).toContain('Part 3 of 3:\nnnn');
    });

    it('is cut at a space when there is one', () => {
      expect(splitParts('aa bb cc', 5)).toEqual(['aa bb', 'cc']);
      expect(splitParts(' short ', 30)).toEqual(['short']);
      expect(splitParts('', 30)).toEqual([]);
    });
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
