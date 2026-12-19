import { describe, expect, it } from 'vitest';
import { folderTags, frontmatterTags, noteBasename, parseSummary, reelBody, slugify, splitTags, topTags, veilleBody } from '../src/note.js';
import { normalizeTag } from '../src/shared/tags.js';

describe('normalizeTag (parity with src/tags.ts)', () => {
  it('lowercases, strips accents, dashes runs', () => {
    expect(normalizeTag('Éclair au Café')).toBe('eclair-au-cafe');
    expect(normalizeTag('C++ / STL')).toBe('c/stl');
    expect(normalizeTag('  spaced  out  ')).toBe('spaced-out');
  });
  it('keeps / as hierarchy and tidies separators', () => {
    expect(normalizeTag('lang/TypeScript')).toBe('lang/typescript');
    expect(normalizeTag('a - / - b')).toBe('a/b');
    expect(normalizeTag('//double//slash//')).toBe('double/slash');
  });
  it('is idempotent', () => {
    const once = normalizeTag('Déjà Vu / Rêves');
    expect(normalizeTag(once)).toBe(once);
  });
});

describe('slugify', () => {
  it('keeps the first words, hyphen-joined, capped', () => {
    expect(slugify('Automate Instagram Reels to Obsidian Notes')).toBe(
      'automate-instagram-reels-to-obsidian-notes',
    );
    expect(slugify('One two three four five six seven eight')).toBe('one-two-three-four-five-six-seven');
  });
  it('empty title yields empty slug', () => {
    expect(slugify('')).toBe('');
    expect(slugify('!!!')).toBe('');
  });
});

describe('splitTags', () => {
  it('lifts the ## Tags section into a normalized list and strips it from the body', () => {
    const { body, tags } = splitTags('**A reel.**\n\n## Ideas & actions\n- do X\n\n## Tags\n#AI #Productivity #ai #self-hosted');
    expect(body).toContain('## Ideas & actions');
    expect(body).not.toContain('## Tags');
    expect(tags).toEqual(['ai', 'productivity', 'self-hosted']);
  });
  it('no Tags section → empty list, body untouched', () => {
    const { body, tags } = splitTags('just a body');
    expect(body).toBe('just a body');
    expect(tags).toEqual([]);
  });
});

describe('reelBody', () => {
  const reel = {
    code: 'DYh3sFeotZD',
    title: 'Automate Reels to Notes',
    body: '**A reel about automation.**\n\n## Ideas & actions\n- build it',
    transcript: 'hello world',
  };

  it('folderTags: one tag per folder level, canonical form', () => {
    expect(folderTags('Bookmarks/Instagram')).toEqual(['bookmarks', 'instagram']);
    expect(folderTags('Bookmarks/Web Articles/')).toEqual(['bookmarks', 'web-articles']);
  });

  it('H1, summary, mp4 embed, transcript, in that order', () => {
    const md = reelBody(reel);
    expect(md.startsWith('# Automate Reels to Notes\n\n**A reel about automation.**')).toBe(true);
    expect(md.indexOf('![[DYh3sFeotZD.mp4]]')).toBeGreaterThan(md.indexOf('## Ideas'));
    expect(md).toContain('## Transcript\n\nhello world');
    expect(md).not.toMatch(/^---/); // the brain adds the frontmatter
  });

  it('no title → no H1; empty transcript → placeholder', () => {
    const md = reelBody({ ...reel, title: '', transcript: '' });
    expect(md).not.toContain('# Automate');
    expect(md).toContain('(no speech detected)');
  });
});

describe('veilleBody', () => {
  it('puts a link or an embed under Source, and has no Transcript section when there is nothing to transcribe', () => {
    expect(veilleBody({ title: 'o/r', body: '**A repo.**', source: 'https://github.com/o/r' })).toBe('# o/r\n\n**A repo.**\n\n## Source\n\nhttps://github.com/o/r\n');
    expect(veilleBody({ title: '', body: 'b', source: '![[yt-x.jpg]]', transcript: '' })).toBe('b\n\n## Source\n\n![[yt-x.jpg]]\n\n## Transcript\n\n(no speech detected)\n');
  });

  it('keeps what was read on screen in a section of its own, between the source and the transcript', () => {
    expect(veilleBody({ title: '', body: 'b', source: 's', onscreen: '3 free tools', transcript: '[Music]' })).toBe(
      'b\n\n## Source\n\ns\n\n## On screen\n\n3 free tools\n\n## Transcript\n\n[Music]\n',
    );
    expect(veilleBody({ title: '', body: 'b', source: 's', onscreen: '', transcript: 'said' })).not.toContain('On screen');
  });
});

describe('noteBasename', () => {
  it('uses the slug when there is a title, the code otherwise', () => {
    expect(noteBasename('2026-07-15', 'My Great Title', 'ABC123')).toBe('2026-07-15_my-great-title');
    expect(noteBasename('2026-07-15', '', 'ABC123')).toBe('2026-07-15_ABC123');
  });
});

describe('tag vocabulary', () => {
  it('reads normalized frontmatter tags, and nothing from a note without them', () => {
    expect(frontmatterTags('---\ndomain:\n  - x\ntags:\n  - Claude Code\n  - homelab\n---\n\nbody #ignored')).toEqual(['claude-code', 'homelab']);
    expect(frontmatterTags('no frontmatter #tag')).toEqual([]);
    expect(frontmatterTags('---\ntags: [unclosed\n---\n')).toEqual([]);
  });

  it('ranks by notes using a tag, merges hyphen variants under the hyphenated spelling', () => {
    const notes = [
      ['bookmarks', 'claudecode', 'homelab'],
      ['bookmarks', 'claudecode'],
      ['bookmarks', 'claude-code', 'homelab'],
      ['bookmarks', 'docker'],
    ];
    expect(topTags(notes, 2, ['bookmarks'])).toEqual(['claude-code', 'homelab']);
    expect(topTags(notes, 10, ['bookmarks'])).toEqual(['claude-code', 'homelab', 'docker']);
  });
});

describe('parseSummary', () => {
  const good = (tags: string, category = 'dev-tools'): string =>
    `**Self-host a feed reader.**\n\n## Ideas & actions\n\n- Try it\n\n## Category\n\n${category}\n\n## Tags\n\n${tags}`;

  it('passes a well-formed summary and lifts Category and Tags out of the body', () => {
    const out = parseSummary(good('#rss #self-hosting #docker'));
    expect(out).toEqual({
      body: '**Self-host a feed reader.**\n\n## Ideas & actions\n\n- Try it',
      tags: ['rss', 'self-hosting', 'docker'],
      category: 'dev-tools',
      topics: [],
      problems: [],
    });
  });

  it('lifts the Related topics section out of the body, whatever its place', () => {
    const s = '**D.**\n\n## Ideas & actions\n\n- x\n\n## Related topics\n\ncuisine, sport\n\n## Category\n\nhome\n\n## Tags\n\n#a #b #c';
    const out = parseSummary(s);
    expect(out.topics).toEqual(['cuisine', 'sport']);
    expect(out.body).not.toContain('Related');
    expect(out.problems).toEqual([]);
    expect(parseSummary(s.replace('cuisine, sport', 'none')).topics).toEqual([]);
  });

  it('respells tags to the vocabulary and keeps only the first new one', () => {
    const out = parseSummary(good('#claudecode #brandnew #AI-Agents #another #homelab'), ['claude-code', 'ai-agents', 'homelab']);
    expect(out.tags).toEqual(['claude-code', 'brandnew', 'ai-agents', 'homelab']);
    expect(out.problems).toEqual([]);
  });

  it('cuts more than six tags without rejecting', () => {
    expect(parseSummary(good('#a #b #c #d #e #f #g #h')).tags).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('finds the category after the Tags section too, and accepts it in backticks', () => {
    const out = parseSummary('**X.**\n\n## Ideas & actions\n\n- y\n\n## Tags\n\n#a #b #c\n\n## Category\n\n`home`');
    expect(out.category).toBe('home');
    expect(out.problems).toEqual([]);
  });

  it('reports every problem it cannot fix', () => {
    const out = parseSummary('A reel about [[note]].\n\n## Ideas\n\n- y\n\n## Category\n\nmisc\n\n## Tags\n\n#a #b');
    expect(out.problems).toEqual([
      'the first line is not a bold one-line description',
      'the "## Ideas & actions" section is missing',
      'it has 2 usable tag(s), 3 to 6 are needed',
      'the category "misc" is not one of ai-agents, dev-tools, self-hosting, web-design, finance, home, other',
    ]);
  });

  it('spaces out double brackets instead of rejecting, so the body can never link or embed', () => {
    const out = parseSummary('**Turns [[wikilinks]] into links.**\n\n## Ideas & actions\n\n- embed ![[x.mp4]] and [[[deep]]]\n\n## Category\n\nhome\n\n## Tags\n\n#a #b #c');
    expect(out.problems).toEqual([]);
    expect(out.body).toContain('**Turns [ [wikilinks] ] into links.**');
    expect(out.body).toContain('![ [x.mp4] ] and [ [ [deep] ] ]');
  });

  it('counts tags after dropping the extra new ones', () => {
    const out = parseSummary(good('#new1 #new2 #new3 #known'), ['known']);
    expect(out.tags).toEqual(['new1', 'known']);
    expect(out.problems).toContain('it has 2 usable tag(s), 3 to 6 are needed');
  });
});
