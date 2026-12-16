import { describe, expect, it } from 'vitest';
import { composeNote, folderTags, noteBasename, normalizeTag, slugify, splitTags } from '../src/note.js';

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

describe('composeNote', () => {
  const reel = {
    code: 'DYh3sFeotZD',
    sourceUrl: 'https://www.instagram.com/reel/DYh3sFeotZD/',
    author: '0xloucash',
    saved: '2026-07-15',
    title: 'Automate Reels to Notes',
    body: '**A reel about automation.**\n\n## Ideas & actions\n- build it',
    transcript: 'hello world',
    tags: ['ai', 'python'],
  };
  const conv = { topicSlug: 'bookmarks/instagram', topicTags: ['bookmarks', 'instagram'] };

  it('folderTags: one tag per folder level, canonical form', () => {
    expect(folderTags('Bookmarks/Instagram')).toEqual(['bookmarks', 'instagram']);
    expect(folderTags('Bookmarks/Web Articles/')).toEqual(['bookmarks', 'web-articles']);
  });

  it('stamps the conventions frontmatter (domain, created, agent-generated, merged tags)', () => {
    const md = composeNote(reel, conv);
    expect(md).toMatch(/^---\n/);
    expect(md).toContain('domain:\n  - bookmarks/instagram');
    expect(md).toContain('type: reel');
    expect(md).toContain('status: active');
    expect(md).toContain('created: 2026-07-15');
    expect(md).toContain('agent-generated: true');
    // topic tags first, then extracted, deduped
    const tagsBlock = md.slice(0, md.indexOf('source:'));
    expect(tagsBlock).toContain('- bookmarks');
    expect(tagsBlock).toContain('- instagram');
    expect(tagsBlock).toContain('- ai');
    expect(md).toContain('author: 0xloucash');
  });

  it('embeds the mp4 and appends the transcript', () => {
    const md = composeNote(reel, conv);
    expect(md).toContain('![[DYh3sFeotZD.mp4]]');
    expect(md).toContain('## Transcript\n\nhello world');
    expect(md).toContain('# Automate Reels to Notes');
  });

  it('no title → no H1; empty transcript → placeholder', () => {
    const md = composeNote({ ...reel, title: '', transcript: '' }, conv);
    expect(md).not.toContain('# Automate');
    expect(md).toContain('(no speech detected)');
  });

  it('deduplicates overlapping topic/extracted tags', () => {
    const md = composeNote({ ...reel, tags: ['instagram', 'AI'] }, conv);
    expect(md.match(/- instagram/g)).toHaveLength(1);
  });
});

describe('noteBasename', () => {
  it('uses the slug when there is a title, the code otherwise', () => {
    expect(noteBasename('2026-07-15', 'My Great Title', 'ABC123')).toBe('2026-07-15_my-great-title');
    expect(noteBasename('2026-07-15', '', 'ABC123')).toBe('2026-07-15_ABC123');
  });
});
