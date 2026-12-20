import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The runner image builds from runner/ alone, so it carries copies of these brain files.
const eol = (f: string): string => readFileSync(f, 'utf8').replace(/\r\n/g, '\n'); // autocrlf-proof

describe('runner shared copies', () => {
  for (const f of ['tags', 'vault-tls']) {
    it(`runner/src/shared/${f}.ts equals src/brain/${f}.ts`, () => {
      expect(
        eol(`runner/src/shared/${f}.ts`),
        `runner copy of ${f}.ts is stale: run \`npm run sync:runner-shared\``,
      ).toBe(eol(`src/brain/${f}.ts`));
    });
  }
  // The web image builds from web/ alone, so it carries the topic icon/colour lists too.
  it('web/src/shared/topic-style.ts equals src/brain/taxonomy/style.ts', () => {
    expect(eol('web/src/shared/topic-style.ts'), 'web copy of style.ts is stale: run `npm run sync:web-shared`').toBe(
      eol('src/brain/taxonomy/style.ts'),
    );
  });
});
