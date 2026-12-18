import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Reads the build output: `npm test` builds first (see package.json), so dist is always fresh.
const DIST = join(process.cwd(), 'dist');

// Identifiers React/SVG code carries as strings; they are never fetched.
const ALLOWED = [
  /^http:\/\/www\.w3\.org\/(1998\/Math\/MathML|1999\/xlink|2000\/svg|XML\/1998\/namespace)$/,
  /^https:\/\/react\.dev\/errors\/?$/,
  // The one address that IS fetched, and only when play is pressed on a YouTube card (the CSP's frame-src).
  /^https:\/\/www\.youtube-nocookie\.com\/embed\//,
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

describe('web/dist', () => {
  it('is built with an index.html and hashed assets', () => {
    expect(existsSync(join(DIST, 'index.html'))).toBe(true);
    expect(files(join(DIST, 'assets')).length).toBeGreaterThan(0);
  });

  it('index.html links the favicon', () => {
    expect(readFileSync(join(DIST, 'index.html'), 'utf8')).toMatch(/<link[^>]*rel="icon"[^>]*href="[^"]+"/);
  });

  it('index.html has no inline script or style (the CSP forbids both)', () => {
    const html = readFileSync(join(DIST, 'index.html'), 'utf8');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(html).not.toMatch(/<style|\sstyle=/);
  });

  it('contains no outside address (fonts and all assets are bundled)', () => {
    const offenders: string[] = [];
    for (const f of files(DIST).filter((p) => /\.(html|js|css|svg)$/.test(p))) {
      // License banners (/*! … */) may cite a project URL; code may not.
      const text = readFileSync(f, 'utf8').replace(/\/\*![\s\S]*?\*\//g, '');
      for (const m of text.matchAll(/(?:https?:)?\/\/[A-Za-z0-9][^\s"'`)<>\\]*/g)) {
        const hit = m[0];
        if (!/^https?:\/\//.test(hit) && !/^\/\/(fonts|cdn)\./.test(hit)) continue; // bare `//` = JS comment or path
        if (!ALLOWED.some((re) => re.test(hit))) offenders.push(`${f}: ${hit}`);
      }
      if (/@import\s+url\(\s*['"]?https?:/.test(text)) offenders.push(`${f}: @import url(http`);
    }
    expect(offenders).toEqual([]);
  });
});
