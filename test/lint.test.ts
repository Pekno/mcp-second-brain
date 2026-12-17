import { describe, it, expect } from 'vitest';
import { lintVault, lintDeltaLine, type LintNote } from '../src/brain/lint.js';
import { vaultHealth } from '../src/brain/core.js';
import { sendDigest, isMonday } from '../src/brain/scheduler.js';
import { AdapterRegistry } from '../src/brain/adapters/registry.js';
import { TopicStore } from '../src/brain/taxonomy/store.js';
import { loadConfig } from '../src/brain/config.js';
import type { ServerContext } from '../src/brain/context.js';
import { FakeVault } from './fake-vault.js';

const note = (path: string, fm: Record<string, unknown> = {}, body = ''): LintNote => ({
  path,
  frontmatter: { domain: ['house'], ...fm },
  body,
});
const TODAY = '2026-07-06';

describe('lintVault', () => {
  it('flags isolated notes and dead links, resolving by path or basename, ignoring code and attachments', () => {
    const r = lintVault(
      [
        note('A/one.md', {}, 'see [[two]] and [[A/missing|alias]] and ![[clip.mp4]] and `[[inline]]`\n```\n[[fenced]]\n```\n'),
        note('A/two.md', {}, '[[One#heading]]'),
        note('A/lonely.md'),
      ],
      ['house'],
      TODAY,
    );
    expect(r.counts.dead_links).toBe(1);
    expect(r.samples.dead_links).toEqual(['A/one.md → A/missing']);
    expect(r.samples.isolated).toEqual(['A/lonely.md']);
  });

  it('flags duplicate sources, domains, tags and statuses', () => {
    const r = lintVault(
      [
        note('a.md', { source: 'http://x', tags: ['Bad Tag', 'ok'], status: 'archive' }),
        note('b.md', { source: 'http://x', tags: ['ok'], domain: ['nope'] }),
        note('c.md', { domain: [] }),
      ],
      ['house'],
      TODAY,
    );
    expect(r.counts.duplicate_sources).toBe(1);
    expect(r.counts.unknown_domain).toBe(1);
    expect(r.counts.no_domain).toBe(1);
    expect(r.samples.stray_tags).toEqual(['Bad Tag']);
    expect(r.samples.singleton_tags).toEqual(['Bad Tag']);
    expect(r.samples.noncanonical_status).toEqual(['a.md (archive)']);
  });

  it('flags expired notes (unless retired) and unpaired supersedes links', () => {
    const r = lintVault(
      [
        note('old.md', { valid_until: new Date('2026-01-01T00:00:00Z') }),
        note('gone.md', { valid_until: '2026-01-01', status: 'archive' }),
        note('fresh.md', { valid_until: '2027-01-01' }),
        note('new.md', { supersedes: '[[old]]' }),
        note('paired-a.md', { supersedes: 'paired-b.md' }),
        note('paired-b.md', { superseded_by: '[[paired-a]]' }),
        note('orphan.md', { superseded_by: 'fresh.md' }),
      ],
      ['house'],
      TODAY,
    );
    expect(r.samples.expired).toEqual(['old.md (2026-01-01)']);
    expect(r.samples.supersedes_unpaired).toEqual(['new.md supersedes old.md', 'orphan.md superseded_by fresh.md']);
  });

  it('resolves like Obsidian: path suffixes, ambiguous basenames, dotted names, attachments, private targets', () => {
    const r = lintVault(
      [
        note('A/Sub/Note.md', {}, '[[Node.js]]'),
        note('B/dup.md'),
        note('C/dup.md'),
        note('D/linker.md', {}, '[[Sub/Note]] [[dup]] [[Vue.js]] [[clip.mp4]] [[_Private/x]] [[Socket.io]]'),
        note('E/Node.js.md'),
        note('E/Socket.io.md', {}, '[[D/linker]]'),
      ],
      ['house'],
      TODAY,
    );
    expect(r.samples.dead_links).toEqual(['D/linker.md → Vue.js']);
    expect(r.counts.dead_links).toBe(1);
    expect(r.counts.isolated).toBe(0); // both `dup` notes count as linked; Node.js/Socket.io get inbound links
  });

  it('bounds samples to 20 while counting everything', () => {
    const many = Array.from({ length: 30 }, (_, i) => note(`n${i}.md`));
    const r = lintVault(many, ['house'], TODAY);
    expect(r.counts.isolated).toBe(30);
    expect(r.samples.isolated).toHaveLength(20);
  });
});

describe('duplicate sources', () => {
  it('ignores source: memory (learned notes), still flags a real repeated source', () => {
    const r = lintVault(
      [
        note('A/one — learned.md', { source: 'memory' }),
        note('B/two — learned.md', { source: 'memory' }),
        note('A/x.md', { source: 'https://e.com/a' }),
        note('A/y.md', { source: 'https://e.com/a' }),
      ],
      ['house'],
      TODAY,
    );
    expect(r.counts.duplicate_sources).toBe(1);
    expect(r.samples.duplicate_sources[0]).toContain('https://e.com/a');
  });
});

describe('lesson notes', () => {
  it('counts a lesson without a valid kind as lesson_malformed', () => {
    const r = lintVault(
      [
        note('L/ok.md', { type: 'lesson', kind: 'correction' }),
        note('L/none.md', { type: 'lesson' }),
        note('L/bad.md', { type: 'lesson', kind: 'rant' }),
        note('L/other.md', { type: 'note' }),
      ],
      ['house'],
      TODAY,
    );
    expect(r.counts.lesson_malformed).toBe(2);
    expect(r.samples.lesson_malformed).toEqual(['L/none.md (kind: missing)', 'L/bad.md (kind: rant)']);
  });
});

describe('lintDeltaLine', () => {
  const zero = { isolated: 0, dead_links: 0, duplicate_sources: 0, unknown_domain: 0, no_domain: 0, stray_tags: 0, singleton_tags: 0, noncanonical_status: 0, expired: 0, supersedes_unpaired: 0, lesson_malformed: 0 };
  it('leaves singleton_tags out of the line', () => {
    expect(lintDeltaLine(zero, { ...zero, singleton_tags: 600 })).toBe('');
    expect(lintDeltaLine(undefined, { ...zero, singleton_tags: 600 })).toBe('');
  });
  it('lists only changed counts with deltas', () => {
    const prev = { ...zero, dead_links: 34, duplicate_sources: 101, isolated: 5 };
    const cur = { ...zero, dead_links: 31, duplicate_sources: 0, isolated: 5, no_domain: 2 };
    expect(lintDeltaLine(prev, cur)).toBe('Vault lint: dead links 31 (−3), duplicate sources 0 (−101), no domain 2 (+2)');
  });
  it('first run lists non-zero counts; no change gives no line', () => {
    expect(lintDeltaLine(undefined, { ...zero, dead_links: 4 })).toBe('Vault lint: dead links 4');
    expect(lintDeltaLine(zero, zero)).toBe('');
  });
});

describe('weekly digest line', () => {
  const MONDAY = '2026-07-06T12:00:00.000Z';
  const TUESDAY = '2026-07-07T12:00:00.000Z';
  function setup(now: string) {
    const vault = new FakeVault(new Map([['House/a.md', '---\ndomain: [house]\n---\n[[gone]]']]));
    const registry = new AdapterRegistry();
    registry.register(vault as never);
    const store = new TopicStore(':memory:', registry);
    store.createTopic({ slug: 'house', label: 'House' }, now);
    const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
    const ctx: ServerContext = {
      config: { ...config, NTFY_URL: 'https://ntfy.example.com/b' },
      registry,
      store,
      now: () => now,
    };
    const bodies: string[] = [];
    const fetchImpl = async (_u: string, init?: RequestInit) => (bodies.push(String(init?.body)), new Response('', { status: 200 }));
    return { ctx, store, vault, bodies, fetchImpl };
  }

  it('isMonday follows the injected date', () => {
    expect(isMonday(MONDAY)).toBe(true);
    expect(isMonday(TUESDAY)).toBe(false);
  });

  it('on Monday sends the lint line even with an empty agenda, then only deltas', async () => {
    const s = setup(MONDAY);
    expect(await sendDigest(s.ctx, s.fetchImpl)).toBe(true);
    expect(s.bodies[0]).toBe('Vault lint: isolated 1, dead links 1');
    expect(await sendDigest(s.ctx, s.fetchImpl)).toBe(false); // nothing changed → no line, nothing due
    s.vault.notes.set('House/a.md', '---\ndomain: [house]\n---\nclean');
    expect(await sendDigest(s.ctx, s.fetchImpl)).toBe(true);
    expect(s.bodies[1]).toBe('Vault lint: dead links 0 (−1)');
  });

  it('other days skip the lint entirely, and a lint failure never blocks the digest', async () => {
    const t = setup(TUESDAY);
    expect(await sendDigest(t.ctx, t.fetchImpl)).toBe(false);
    expect(t.vault.reads).toBe(0);
    const m = setup(MONDAY);
    m.vault.walk = async () => {
      throw new Error('vault down');
    };
    expect(await sendDigest(m.ctx, m.fetchImpl)).toBe(false); // no agenda, no line — and no throw
  });
});

describe('vaultHealth redaction', () => {
  it('redacts samples and drops dead links to private paths', async () => {
    const vault = new FakeVault(
      new Map([['a.md', '---\ndomain: [house]\nsource: ghp_012345678901234567890123456789012345x\n---\n[[_Private/x]] [[gone]]'],
               ['b.md', '---\ndomain: [house]\nsource: ghp_012345678901234567890123456789012345x\n---\n']]),
    );
    const registry = new AdapterRegistry();
    registry.register(vault as never);
    const store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
    const r = await vaultHealth({ config, registry, store, now: () => '2026-07-06T12:00:00.000Z' });
    expect(r.samples.dead_links).toEqual(['a.md → gone']);
    expect(r.counts.dead_links).toBe(1);
    expect(JSON.stringify(r.samples)).not.toContain('ghp_0123');
    expect(r.samples.duplicate_sources[0]).toContain('[REDACTED');
  });
});

describe('vaultHealth', () => {
  it('reads every visible note, skipping _Private and counting unreadable ones', async () => {
    const vault = new FakeVault(new Map([['a.md', '---\ndomain: [house]\n---\n'], ['_Private/x.md', 'secret']]));
    const base = vault.readNote.bind(vault);
    vault.readNote = async (p: string) => (p === 'bad.md' ? Promise.reject(new Error('x')) : base(p));
    vault.notes.set('bad.md', '');
    const registry = new AdapterRegistry();
    registry.register(vault as never);
    const store = new TopicStore(':memory:', registry);
    const { config } = loadConfig({ DATA_DIR: './data' } as NodeJS.ProcessEnv);
    const r = await vaultHealth({ config, registry, store, now: () => '2026-07-06T12:00:00.000Z' });
    expect(r.notes).toBe(1);
    expect(r.unreadable).toBe(1);
  });
});
