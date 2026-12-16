import { beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../src/ig.js', () => ({ fetchReels: vi.fn() }));
vi.mock('../src/transcribe.js', () => ({ transcribeVideo: vi.fn(async () => 'spoken words') }));
vi.mock('../src/claude.js', async (original) => ({
  ...(await original<typeof import('../src/claude.js')>()),
  runClaude: vi.fn(async () => '**A reel.**\n\n## Ideas & actions\n\n- Try it\n\n## Category\n\ndev-tools\n\n## Tags\n\n#one #two #three'),
}));

import { fetchReels } from '../src/ig.js';
import { runClaude } from '../src/claude.js';
import { instagramBookmarksJob } from '../src/jobs/instagram-bookmarks.js';
import { loadConfig } from '../src/config.js';
import { loadJson, saveJson } from '../src/jobs/types.js';
import type { ClaudeAuth } from '../src/claude.js';
import type { VaultClient } from '../src/vault.js';

const fetchMock = vi.mocked(fetchReels);
const claudeMock = vi.mocked(runClaude);

/** A vault whose media folder holds `media`, recording what the job writes. */
function fakeVault(media: string[], opts: { failNote?: boolean; failList?: boolean } = {}) {
  const calls = { list: [] as string[], binaries: [] as string[], notes: [] as string[] };
  const vault = {
    async list(folder: string) {
      calls.list.push(folder);
      if (opts.failList) throw new Error('vault LIST failed (502)');
      return media;
    },
    async exists() {
      return false;
    },
    async putBinary(p: string) {
      calls.binaries.push(p);
    },
    async putNote(p: string) {
      if (opts.failNote) throw new Error('vault PUT failed (502)');
      calls.notes.push(p);
    },
  } as unknown as VaultClient;
  return { vault, calls };
}

let stateDir: string;
const stateFile = (name: string): string => path.join(stateDir, name);

function jobWith(vault: VaultClient) {
  const cfg = loadConfig({
    OBSIDIAN_API_URL: 'https://vault.example:27124',
    OBSIDIAN_API_KEY: 'k',
    STATE_DIR: stateDir,
  } as NodeJS.ProcessEnv);
  return instagramBookmarksJob(cfg, vault, {} as ClaudeAuth);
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
    const failed = await jobWith(fakeVault([], { failNote: true }).vault).run();
    expect(failed.ok).toBe(false);
    expect(failed.itemLog).toEqual([{ key: 'CCC', ok: false, error: 'vault PUT failed (502)', ms: expect.any(Number), tokens: 0 }]);
    expect(await loadJson(stateFile('pending.json'), [])).toEqual(['CCC']);
    expect(await loadJson(stateFile('processed.json'), [])).toEqual([]);

    // Next cycle: the mp4 from the failed attempt is in media/, but the code is still pending.
    fetchMock.mockResolvedValueOnce(await reel());
    const { vault, calls } = fakeVault(['CCC.mp4']);
    const retried = await jobWith(vault).run();
    expect(await skipSeen()).toEqual([]); // not treated as imported
    expect(retried).toMatchObject({ ok: true, items: 1, itemLog: [{ key: 'CCC', ok: true }] });
    expect(calls.binaries).toEqual(['Bookmarks/Instagram/media/CCC.mp4']);
    expect(calls.notes).toHaveLength(1);
    expect(await loadJson(stateFile('pending.json'), ['x'])).toEqual([]);
    expect(await loadJson(stateFile('processed.json'), [])).toEqual(['333']);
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
    const { vault, calls } = fakeVault([]);
    const result = await jobWith(vault).run();
    expect(result).toMatchObject({ ok: true, items: 1 });
    expect(claudeMock.mock.calls[1]![0]).toContain('A previous answer was rejected because the first line is not a bold');
    expect(calls.notes).toHaveLength(1);
  });

  it('fails the reel before any write when the answer is rejected twice, so the next cycle retries it', async () => {
    fetchMock.mockResolvedValueOnce(await reel());
    claudeMock.mockResolvedValueOnce(bad).mockResolvedValueOnce(bad);
    const { vault, calls } = fakeVault([]);
    const result = await jobWith(vault).run();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('summary rejected twice');
    expect(calls.binaries).toEqual([]);
    expect(calls.notes).toEqual([]);
    expect(await loadJson(stateFile('processed.json'), [])).toEqual([]);
  });
});
