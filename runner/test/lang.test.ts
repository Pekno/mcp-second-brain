import { describe, expect, it } from 'vitest';
import { loadSummaryPrompt } from '../src/veille.js';

describe('summary prompt language', () => {
  it('asks for the prose in APP_LANGUAGE (English by default) and keeps the parsed parts as written', async () => {
    expect(await loadSummaryPrompt('summarize.md')).toContain('Write the description and the bullets in English.');
    const fr = await loadSummaryPrompt('summarize.md', 'fr');
    expect(fr).toContain('Write the description and the bullets in French.');
    expect(fr).toContain('## Ideas & actions');
  });
});
