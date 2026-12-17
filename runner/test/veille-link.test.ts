import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkReels, BATCH_SIZE } from '../src/jobs/veille-link.js';
import { BOOKMARKS_TOPIC } from '../src/jobs/instagram-bookmarks.js';

interface N {
  fm: Record<string, unknown>;
  body: string;
}
const reel = (domain: unknown, extra: Record<string, unknown> = {}): N => ({
  fm: { type: 'reel', domain, tags: ['t'], category: 'home', ...extra },
  body: '# T\n\n**A meal prep reel.**\n\n## Ideas',
});

function fake(notes: Map<string, N>) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const brain = {
    async call<R>(name: string, args: Record<string, unknown>): Promise<R> {
      calls.push({ name, args });
      switch (name) {
        case 'list_topics':
          return {
            topics: [
              { slug: 'cuisine', label: 'Cuisine', routes_when: 'recipes', sensitivity: 'normal' },
              { slug: 'sport', label: 'Sport', routes_when: 'training', sensitivity: 'normal' },
              { slug: 'finance', label: 'Finance', routes_when: 'money', sensitivity: 'high' },
              { slug: BOOKMARKS_TOPIC, label: 'B', routes_when: '', sensitivity: 'normal' },
            ],
          } as R;
        case 'list_notes':
          return { notes: [...notes.keys()].map((p) => ({ path: p, title: p.split('/').pop()!.replace(/\.md$/, '') })) } as R;
        case 'get_note': {
          const n = notes.get(String(args.path))!;
          return { frontmatter: n.fm, body: n.body } as R;
        }
        case 'update_note':
          notes.get(String(args.path))!.fm.domain = (args.frontmatter_patch as { domain: string[] }).domain;
          return {} as R;
      }
      throw new Error(`unexpected ${name}`);
    },
  };
  return { brain, calls };
}

async function setup(notes: Map<string, N>, answer: (prompt: string) => unknown) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vl-'));
  const { brain, calls } = fake(notes);
  const prompts: string[] = [];
  const go = (apply: boolean, today = '2026-12-16') =>
    linkReels({ brain, stateDir, today, apply, rules: 'RULES', claude: async (p) => (prompts.push(p), JSON.stringify(answer(p))) });
  return { go, calls, prompts, stateDir, proposals: () => path.join(stateDir, 'veille-link-dry', 'proposals.json') };
}

const B = [BOOKMARKS_TOPIC];

describe('veille-link', () => {
  it('dry run: skips linked reels, validates picks, batches by 20, writes nothing to the brain', async () => {
    const notes = new Map<string, N>();
    for (let i = 0; i < 25; i++) notes.set(`V/r${String(i).padStart(2, '0')}.md`, reel(B));
    notes.set('V/linked.md', reel([...B, 'sport']));
    notes.set('V/other.md', { fm: { type: 'note', domain: B }, body: 'x' });
    const { go, calls, prompts, proposals } = await setup(notes, () => ({
      reels: [{ id: 1, topics: ['cuisine', 'finance', 'nope', 'cuisine'] }, { id: 2, topics: ['sport', 'cuisine', 'sport'] }],
    }));
    const r = await go(false);
    expect(prompts).toHaveLength(2); // 25 reels = 20 + 5
    expect(prompts[0]!.match(/^\d+\. title:/gm)).toHaveLength(BATCH_SIZE);
    expect(prompts[0]).not.toContain('linked');
    expect(prompts[0]).not.toContain('finance'); // high topic never offered
    expect(calls.some((c) => c.name === 'update_note')).toBe(false);
    const p = JSON.parse(await fs.readFile(proposals(), 'utf8'));
    expect(p.items).toHaveLength(4); // reels 1 and 2 of each batch
    expect(p.items[0]).toEqual({ path: 'V/r00.md', domain: B, topics: ['cuisine'] });
    expect(p.items[1].topics).toEqual(['sport', 'cuisine']);
    expect(r.items).toBe(4);
    expect(await fs.readFile(proposals().replace('.json', '.md'), 'utf8')).toContain('r00 → cuisine');
  });

  it('apply: patches domain, keeps the old list, deletes proposals, never calls Claude', async () => {
    const notes = new Map([['V/a.md', reel(B)]]);
    const { go, proposals, prompts } = await setup(notes, () => ({ reels: [{ id: 1, topics: ['cuisine'] }] }));
    await go(false);
    const n = prompts.length;
    const r = await go(true);
    expect(prompts.length).toBe(n);
    expect(notes.get('V/a.md')!.fm.domain).toEqual([...B, 'cuisine']);
    expect(r.items).toBe(1);
    await expect(fs.access(proposals())).rejects.toBeDefined();
    expect((await go(true)).message).toMatch(/no dry-run proposals/);
  });

  it('apply skips a reel whose domain changed since the dry run', async () => {
    const notes = new Map([['V/a.md', reel(B)], ['V/b.md', reel(B)]]);
    const { go } = await setup(notes, () => ({ reels: [{ id: 1, topics: ['cuisine'] }, { id: 2, topics: ['cuisine'] }] }));
    await go(false);
    notes.get('V/a.md')!.fm.domain = [...B, 'sport']; // edited by hand meanwhile
    const r = await go(true);
    expect(notes.get('V/a.md')!.fm.domain).toEqual([...B, 'sport']);
    expect(notes.get('V/b.md')!.fm.domain).toEqual([...B, 'cuisine']);
    expect(r.message).toContain('1 skipped');
  });

  it('apply refuses stale proposals and leaves the notes alone', async () => {
    const notes = new Map([['V/a.md', reel(B)]]);
    const { go } = await setup(notes, () => ({ reels: [{ id: 1, topics: ['cuisine'] }] }));
    await go(false, '2026-12-01');
    const r = await go(true, '2026-12-16');
    expect(r.message).toMatch(/older than 7 days/);
    expect(notes.get('V/a.md')!.fm.domain).toEqual(B);
  });

  it('a batch whose answer is garbage is skipped with a warning', async () => {
    const { go } = await setup(new Map([['V/a.md', reel(B)]]), () => 'garbage');
    const r = await go(false);
    expect(r.items).toBe(0);
    expect(r.warnings?.join()).toContain('skipped');
  });
});
