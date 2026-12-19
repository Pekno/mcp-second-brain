import { beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../src/ig.js', () => ({ fetchReels: vi.fn() }));
vi.mock('../src/transcribe.js', () => ({ transcribeVideo: vi.fn(async () => 'spoken words, enough of them to count as speech in a reel') }));
vi.mock('../src/claude.js', async (original) => ({
  ...(await original<typeof import('../src/claude.js')>()),
  runClaude: vi.fn(async () => '**A reel.**\n\n## Ideas & actions\n\n- Try it\n\n## Category\n\ndev-tools\n\n## Tags\n\n#one #two #three'),
}));

import { fetchReels } from '../src/ig.js';
import { runClaude } from '../src/claude.js';
import { transcribeVideo } from '../src/transcribe.js';
import { STILLS_PER_RUN, instagramBookmarksJob } from '../src/jobs/instagram-bookmarks.js';
import { loadConfig } from '../src/config.js';
import { loadJson, saveJson } from '../src/jobs/types.js';
import type { ClaudeAuth } from '../src/claude.js';
import type { VaultClient } from '../src/vault.js';

const fetchMock = vi.mocked(fetchReels);
const claudeMock = vi.mocked(runClaude);

/** A vault whose media folder holds `media`, recording what the job reads and writes there (notes go through the brain). */
function fakeVault(media: string[], opts: { failList?: boolean; failGet?: string } = {}) {
  const calls = { list: [] as string[], binaries: [] as string[], gets: [] as string[] };
  const vault = {
    async list(folder: string) {
      calls.list.push(folder);
      if (opts.failList) throw new Error('vault LIST failed (502)');
      return media;
    },
    async getBinary(p: string) {
      calls.gets.push(p);
      if (opts.failGet && p.includes(opts.failGet)) throw new Error(`vault GET ${p} failed (502)`);
      return new Uint8Array([1]);
    },
    async putBinary(p: string) {
      calls.binaries.push(p);
    },
  } as unknown as VaultClient;
  return { vault, calls };
}

/** A brain /mcp over an injected fetch: records every tool call; create_note can fail, or clash `clashes` times. */
function fakeBrain(opts: { failNote?: boolean; clashes?: number; topicTags?: string[] | 'fail'; folder?: string; topics?: unknown[] | 'fail'; failUpdate?: boolean } = {}) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let clashes = opts.clashes ?? 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const { params } = JSON.parse(String(init.body)) as { params: { name: string; arguments: Record<string, unknown> } };
    calls.push({ name: params.name, args: params.arguments });
    const reply = (structuredContent: unknown, isError = false) =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError, structuredContent } }));
    if (params.name === 'describe_topic') {
      return opts.topicTags === 'fail' ? reply({ code: 'unknown_topic', message: 'gone' }, true) : reply({ tags: opts.topicTags ?? [] });
    }
    if (params.name === 'list_topics') {
      return opts.topics === 'fail' ? new Response('bad gateway', { status: 502 }) : reply({ topics: opts.topics ?? [] });
    }
    if (params.name === 'update_note') return opts.failUpdate ? reply({ code: 'x', message: 'no' }, true) : reply({});
    if (opts.failNote) return new Response('bad gateway', { status: 502 });
    if (clashes-- > 0) return reply({ code: 'target_exists', message: 'A note already exists' }, true);
    return reply({ path: `${opts.folder ?? 'Bookmarks/Instagram'}/${params.arguments.title}.md` });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, notes: () => calls.filter((c) => c.name === 'create_note') };
}

let stateDir: string;
const stateFile = (name: string): string => path.join(stateDir, name);

function jobWith(vault: VaultClient, brain = fakeBrain(), env: Record<string, string> = { BRAIN_MCP_TOKEN: 'tok' }) {
  const cfg = loadConfig({
    OBSIDIAN_API_URL: 'https://vault.example:27124',
    OBSIDIAN_API_KEY: 'k',
    STATE_DIR: stateDir,
    ...env,
  } as NodeJS.ProcessEnv);
  return instagramBookmarksJob(cfg, vault, {} as ClaudeAuth, brain.fetchImpl);
}

/** What the fetch helper was told to skip on the most recent run. */
async function skipSeen(): Promise<string[]> {
  return loadJson<string[]>(fetchMock.mock.calls.at(-1)![2], []);
}

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-ig-'));
  fetchMock.mockReset();
  claudeMock.mockClear();
  fetchMock.mockResolvedValue([]);
});

describe('instagram-bookmarks idempotence', () => {
  it('skips reels whose mp4 is already in the vault, even when processed.json is gone', async () => {
    const { vault, calls } = fakeVault(['AAA.mp4', 'BBB.mp4', 'cover.jpg']);
    const result = await jobWith(vault).run();
    expect(result).toMatchObject({ ok: true, items: 0 });
    expect(calls.list).toEqual(['Bookmarks/Instagram/media']);
    expect(await skipSeen()).toEqual(['AAA', 'BBB']); // the state volume knew nothing — the vault did
  });

  it('skips by pk and by code together', async () => {
    await saveJson(stateFile('processed.json'), ['111']);
    await jobWith(fakeVault(['AAA.mp4']).vault).run();
    expect(await skipSeen()).toEqual(['111', 'AAA']);
  });

  it('does not fetch anything when the vault cannot be listed', async () => {
    await expect(jobWith(fakeVault([], { failList: true }).vault).run()).rejects.toThrow(/LIST failed/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a reel whose note write failed is retried, although its mp4 is already in the vault', async () => {
    const reel = async () => {
      const file = stateFile('CCC.mp4');
      await fs.writeFile(file, 'video');
      return [{ pk: '333', code: 'CCC', caption: 'c', author: 'a', taken_at: '2026-12-01T00:00:00Z', file }];
    };

    fetchMock.mockResolvedValueOnce(await reel());
    const failed = await jobWith(fakeVault([]).vault, fakeBrain({ failNote: true })).run();
    expect(failed.ok).toBe(false);
    expect(failed.itemLog).toEqual([{ key: 'CCC', ok: false, error: expect.stringContaining('HTTP 502'), ms: expect.any(Number), tokens: 0 }]);
    expect(await loadJson(stateFile('pending.json'), [])).toEqual(['CCC']);
    expect(await loadJson(stateFile('processed.json'), [])).toEqual([]);

    // Next cycle: the mp4 from the failed attempt is in media/, but the code is still pending.
    fetchMock.mockResolvedValueOnce(await reel());
    const { vault, calls } = fakeVault(['CCC.mp4']);
    const brain = fakeBrain();
    const retried = await jobWith(vault, brain).run();
    expect(await skipSeen()).toEqual([]); // not treated as imported
    expect(retried).toMatchObject({ ok: true, items: 1, itemLog: [{ key: 'CCC', ok: true }] });
    expect(calls.binaries).toEqual(['Bookmarks/Instagram/media/CCC.mp4']);
    expect(brain.notes()).toHaveLength(1);
    expect(await loadJson(stateFile('pending.json'), ['x'])).toEqual([]);
    expect(await loadJson(stateFile('processed.json'), [])).toEqual(['333']);
  });
});

describe('instagram-bookmarks through the brain', () => {
  const reel = async () => {
    const file = stateFile('EEE.mp4');
    await fs.writeFile(file, 'video');
    return [{ pk: '555', code: 'EEE', caption: 'c', author: 'someone', taken_at: '2026-12-01T00:00:00Z', file }];
  };

  it('fails before listing or fetching when no BRAIN_MCP is configured', async () => {
    const { vault, calls } = fakeVault([]);
    await expect(jobWith(vault, fakeBrain(), {}).run()).rejects.toThrow(/BRAIN_MCP_/);
    expect(calls.list).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('creates the note with create_note: topic, title, type, tags, extra_frontmatter, body', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    const brain = fakeBrain();
    const result = await jobWith(fakeVault([]).vault, brain).run();
    const args = brain.notes()[0]!.args as Record<string, any>;
    expect(args).toMatchObject({
      topic: 'projects/bookmarked-instagram-ideas',
      type: 'reel',
      tags: ['one', 'two', 'three'],
      extra_frontmatter: { source: 'https://www.instagram.com/reel/EEE/', author: 'someone', category: 'dev-tools' },
    });
    expect(args.title).toMatch(/^\d{4}-\d{2}-\d{2}_/);
    expect(args.extra_frontmatter.saved).toBe(args.title.slice(0, 10));
    expect(args.body).toContain('![[EEE.mp4]]');
    expect(args.body).toContain('## Transcript\n\nspoken words');
    expect(args.body).not.toMatch(/^---/);
    expect(result.notes).toEqual([`Bookmarks/Instagram/${args.title}.md`]); // the path the brain returned
  });

  it('target_exists: retries once with the reel code as suffix', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    const brain = fakeBrain({ clashes: 1 });
    const result = await jobWith(fakeVault([]).vault, brain).run();
    const [first, second] = brain.notes().map((c) => c.args.title as string);
    expect(second).toBe(`${first}_EEE`);
    expect(result).toMatchObject({ ok: true, items: 1 });
  });

  it('a topic folder different from VAULT_FOLDER is a run warning, not silent', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    const brain = fakeBrain({ folder: 'Projects/Ideas' });
    const result = await jobWith(fakeVault([]).vault, brain).run();
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings![0]).toMatch(/Projects\/Ideas.*VAULT_FOLDER \(Bookmarks\/Instagram\)/);
  });

  it('the vocabulary leaves out the topic tags the brain stamps itself', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    const brain = fakeBrain({ topicTags: ['ideas'] });
    const vault = { ...fakeVault([]).vault, list: async () => ['n.md'], get: async () => '---\ntags: [ideas, bookmarks, real]\n---\n' };
    await jobWith(vault as unknown as VaultClient, brain).run();
    expect(brain.calls[0]).toEqual({ name: 'describe_topic', args: { slug: 'projects/bookmarked-instagram-ideas' } });
    const prompt = claudeMock.mock.calls[0]![0] as string;
    expect(prompt).toContain('#real');
    expect(prompt).not.toContain('#ideas');
    expect(prompt).not.toContain('#bookmarks'); // folder tag, as before
  });
});

describe('instagram-bookmarks related topics', () => {
  const reel = async () => {
    const file = stateFile('EEE.mp4');
    await fs.writeFile(file, 'video');
    return [{ pk: '555', code: 'EEE', caption: 'c', author: 'a', taken_at: '2026-12-01T00:00:00Z', file }];
  };
  const topics = [
    { slug: 'cuisine', label: 'Cuisine', routes_when: 'recipes', sensitivity: 'normal' },
    { slug: 'health', label: 'Health', routes_when: 'money', sensitivity: 'high' },
    { slug: 'health/inv', label: 'Inv', routes_when: 'etf', sensitivity: 'high' }, // inherited high
    { slug: 'projects/bookmarked-instagram-ideas', label: 'B', routes_when: '', sensitivity: 'normal' },
    { slug: 'projects/bookmarked-instagram-ideas/sub', label: 'S', routes_when: '', sensitivity: 'normal' },
    { slug: 'sport', label: 'Sport', routes_when: 'training', sensitivity: 'normal' },
  ];
  const answer = (slugs: string) =>
    `**A reel.**\n\n## Ideas & actions\n\n- Try it\n\n## Category\n\nhome\n\n## Related topics\n\n${slugs}\n\n## Tags\n\n#one #two #three`;

  it('offers only normal, non-bookmarks topics and writes the validated picks into domain', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    claudeMock.mockResolvedValueOnce(answer('cuisine, health, nope, cuisine, sport, `sport`')); // high, unknown, dup dropped; capped at 2
    const brain = fakeBrain({ topics });
    await jobWith(fakeVault([]).vault, brain).run();
    const prompt = claudeMock.mock.calls[0]![0] as string;
    expect(prompt).toContain('- cuisine — Cuisine: recipes');
    expect(prompt).toContain('- sport');
    expect(prompt).not.toContain('health');
    expect(prompt).not.toContain('bookmarked-instagram-ideas/sub');
    const upd = brain.calls.find((c) => c.name === 'update_note')!;
    expect(upd.args.frontmatter_patch).toEqual({ domain: ['projects/bookmarked-instagram-ideas', 'cuisine', 'sport'] });
    expect(brain.notes()[0]!.args.body as string).not.toContain('Related topics');
  });

  it('none, or a failing topic list, leaves the note with its own topic and still imports', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    claudeMock.mockResolvedValueOnce(answer('none'));
    const a = fakeBrain({ topics });
    expect(await jobWith(fakeVault([]).vault, a).run()).toMatchObject({ ok: true, items: 1 });
    expect(a.calls.some((c) => c.name === 'update_note')).toBe(false);

    fetchMock.mockResolvedValueOnce(await reel());
    claudeMock.mockResolvedValueOnce(answer('cuisine'));
    const b = fakeBrain({ topics: 'fail' });
    expect(await jobWith(fakeVault([]).vault, b).run()).toMatchObject({ ok: true, items: 1 });
    expect(b.calls.some((c) => c.name === 'update_note')).toBe(false); // nothing was offered, so nothing is accepted
  });

  it('a failed domain patch does not fail the reel', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    claudeMock.mockResolvedValueOnce(answer('cuisine'));
    expect(await jobWith(fakeVault([]).vault, fakeBrain({ topics, failUpdate: true })).run()).toMatchObject({ ok: true, items: 1 });
  });
});

describe('instagram-bookmarks summary check', () => {
  const reel = async () => {
    const file = stateFile('DDD.mp4');
    await fs.writeFile(file, 'video');
    return [{ pk: '444', code: 'DDD', caption: 'c', author: 'a', taken_at: '2026-12-01T00:00:00Z', file }];
  };
  const bad = 'Just some text about the reel.';
  const good = '**A reel.**\n\n## Ideas & actions\n\n- Try it\n\n## Category\n\nhome\n\n## Tags\n\n#one #two #three';

  it('asks again with the reasons, then writes the note from the second answer', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    claudeMock.mockResolvedValueOnce(bad).mockResolvedValueOnce(good);
    const { vault } = fakeVault([]);
    const brain = fakeBrain();
    const result = await jobWith(vault, brain).run();
    expect(result).toMatchObject({ ok: true, items: 1 });
    expect(claudeMock.mock.calls[1]![0]).toContain('A previous answer was rejected because the first line is not a bold');
    expect(brain.notes()).toHaveLength(1);
  });

  it('fails the reel before any write when the answer is rejected twice, so the next cycle retries it', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    claudeMock.mockResolvedValueOnce(bad).mockResolvedValueOnce(bad);
    const { vault, calls } = fakeVault([]);
    const brain = fakeBrain();
    const result = await jobWith(vault, brain).run();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('summary rejected twice');
    expect(calls.binaries).toEqual([]);
    expect(brain.notes()).toEqual([]);
    expect(await loadJson(stateFile('processed.json'), [])).toEqual([]);
  });
});

describe('instagram-bookmarks look', () => {
  it('a reel in which nothing is said is looked at: its note keeps what is written on screen', async () => {
    const file = stateFile('LLL.mp4');
    await fs.writeFile(file, 'video');
    fetchMock.mockResolvedValueOnce([{ pk: '888', code: 'LLL', caption: 'c', author: 'a', taken_at: '2026-12-01T00:00:00Z', file }]);
    vi.mocked(transcribeVideo).mockResolvedValueOnce('');
    claudeMock.mockResolvedValueOnce('POV: 3 outils gratuits');
    const frames: string[] = [];
    const exec = async (bin: string, args: string[]) => {
      if (bin === 'ffmpeg' && args.at(-1)!.includes('frame-')) frames.push(args.at(-1)!);
      return { stdout: '6.0\n' };
    };
    const cfg = loadConfig({ OBSIDIAN_API_URL: 'https://v:1', OBSIDIAN_API_KEY: 'k', STATE_DIR: stateDir, BRAIN_MCP_TOKEN: 'tok' } as NodeJS.ProcessEnv);
    const brain = fakeBrain();
    const result = await instagramBookmarksJob(cfg, fakeVault([]).vault, {} as ClaudeAuth, brain.fetchImpl, exec).run();
    expect(result).toMatchObject({ ok: true, items: 1 });
    expect(result.warnings).toBeUndefined();
    expect(frames.map((f) => path.basename(f))).toEqual(['frame-01.jpg', 'frame-02.jpg']); // 6 s of video
    expect(claudeMock.mock.calls[0]![0]).toContain('frames cut from a saved Instagram reel');
    expect(claudeMock.mock.calls[1]![0]).toContain('<onscreen>\nPOV: 3 outils gratuits\n</onscreen>');
    expect(brain.notes()[0]!.args.body).toContain('## Source\n\n![[LLL.mp4]]\n\n## On screen\n\nPOV: 3 outils gratuits\n\n## Transcript\n\n(no speech detected)\n');
  });
});

describe('instagram-bookmarks poster still', () => {
  const reel = async () => {
    const file = stateFile('SSS.mp4');
    await fs.writeFile(file, 'video');
    return [{ pk: '777', code: 'SSS', caption: 'c', author: 'someone', taken_at: '2026-12-01T00:00:00Z', file }];
  };
  /** ffprobe reports 9 s; ffmpeg "writes" the jpg (or fails). */
  const execFor = (failFfmpeg = false) => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const exec = async (file: string, args: string[]) => {
      calls.push({ file, args });
      if (file === 'ffmpeg') {
        if (failFfmpeg) throw new Error('ffmpeg exploded');
        await fs.writeFile(args.at(-1)!, 'jpegbytes');
      }
      return { stdout: '9.0\n' };
    };
    return { exec, calls };
  };
  const jobWithExec = (vault: VaultClient, exec: ReturnType<typeof execFor>['exec']) => {
    const cfg = loadConfig({ OBSIDIAN_API_URL: 'https://v:1', OBSIDIAN_API_KEY: 'k', STATE_DIR: stateDir, BRAIN_MCP_TOKEN: 'tok' } as NodeJS.ProcessEnv);
    return instagramBookmarksJob(cfg, vault, {} as ClaudeAuth, fakeBrain().fetchImpl, exec);
  };

  it('cuts one 480px still a third in and uploads it next to the mp4', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    const { vault, calls } = fakeVault([]);
    const { exec, calls: ex } = execFor();
    const result = await jobWithExec(vault, exec).run();
    expect(result).toMatchObject({ ok: true, items: 1 });
    expect(calls.binaries).toEqual(['Bookmarks/Instagram/media/SSS.mp4', 'Bookmarks/Instagram/media/SSS.jpg']);
    const ffmpeg = ex.find((c) => c.file === 'ffmpeg')!.args;
    expect(ffmpeg).toEqual(expect.arrayContaining(['-ss', '3.00', 'scale=480:-2', '-frames:v', '1']));
  });

  it('a still failure never fails the reel', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    const { vault, calls } = fakeVault([]);
    const result = await jobWithExec(vault, execFor(true).exec).run();
    expect(result).toMatchObject({ ok: true, items: 1 });
    expect(calls.binaries).toEqual(['Bookmarks/Instagram/media/SSS.mp4']);
  });

  const M = 'Bookmarks/Instagram/media';

  it('gives earlier reels their poster on a normal run: only videos without one, never an unsafe name, and says so', async () => {
    const { vault, calls } = fakeVault(['a.mp4', 'a.jpg', 'b.mp4', 'c.mp4', '../evil.mp4', 'a b.mp4', 'yt-x.jpg']);
    const result = await jobWithExec(vault, execFor().exec).run();
    expect(result).toMatchObject({ ok: true, items: 0, message: 'posters: 2 added' });
    expect(calls.gets).toEqual([`${M}/b.mp4`, `${M}/c.mp4`]);
    expect(calls.binaries).toEqual([`${M}/b.jpg`, `${M}/c.jpg`]);
    expect((await fs.readdir(stateFile('staging'))).filter((f) => f.startsWith('still-'))).toEqual([]); // nothing left behind

    const settled = await jobWithExec(fakeVault(['a.mp4', 'a.jpg']).vault, execFor().exec).run();
    expect(settled.message).toBeUndefined(); // every video has its poster: nothing to say
  });

  it('cuts at most STILLS_PER_RUN posters a run and counts the rest', async () => {
    const { vault, calls } = fakeVault(Array.from({ length: STILLS_PER_RUN + 2 }, (_, i) => `r${i}.mp4`));
    const result = await jobWithExec(vault, execFor().exec).run();
    expect(calls.binaries).toHaveLength(STILLS_PER_RUN);
    expect(result.message).toBe(`posters: ${STILLS_PER_RUN} added, 2 left for later runs`);
  });

  it('remembers a video ffmpeg cannot read and goes on with the others, also when Instagram refuses the run', async () => {
    const exec = async (file: string, args: string[]) => {
      if (file === 'ffmpeg') {
        if (args.some((a) => a.includes('still-bad'))) throw new Error('bad video');
        await fs.writeFile(args.at(-1)!, 'jpegbytes');
      }
      return { stdout: '9.0\n' };
    };
    const first = fakeVault(['bad.mp4', 'ok.mp4']);
    fetchMock.mockRejectedValueOnce(new Error('Instagram session expired'));
    await expect(jobWithExec(first.vault, exec).run()).rejects.toThrow(/session expired/);
    expect(first.calls.binaries).toEqual([`${M}/ok.jpg`]); // cut before the fetch: it needs no Instagram
    expect(await loadJson(stateFile('stills-failed.json'), [])).toEqual(['bad']);

    const second = fakeVault(['bad.mp4', 'ok.mp4', 'ok.jpg', 'new.mp4']);
    const result = await jobWithExec(second.vault, exec).run();
    expect(second.calls.gets).toEqual([`${M}/new.mp4`]); // the unreadable one is not tried again
    expect(result.message).toBe('posters: 1 added');
  });

  it('stops at a vault refusal without blaming the video, and still imports', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    const { vault, calls } = fakeVault(['a.mp4', 'b.mp4', 'c.mp4'], { failGet: 'b.mp4' });
    const result = await jobWithExec(vault, execFor().exec).run();
    expect(calls.gets).toEqual([`${M}/a.mp4`, `${M}/b.mp4`]); // c waits for a later run
    expect(await loadJson(stateFile('stills-failed.json'), [])).toEqual([]);
    expect(result).toMatchObject({ ok: true, items: 1 });
    expect(result.message).toMatch(/^posters: 1 added, 2 left for later runs — last error: vault GET .*b\.mp4 failed \(502\)$/);
    expect(calls.binaries).toEqual([`${M}/a.jpg`, `${M}/SSS.mp4`, `${M}/SSS.jpg`]);
  });
});
