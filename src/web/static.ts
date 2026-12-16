import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerResponse } from 'node:http';

/**
 * Static files of the built dashboard (the `web/` package, Vite output). Plain Node, no
 * dependency: `index.html` is served behind the session gate by http.ts, `/ui/assets/*` here
 * without one (hashed, public bundle files — nothing in them is data).
 */

/** Content types by extension — the server decides it, never the file. Anything else is a 404. */
const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
};

/** `<package root>/web/dist`, found by walking up from this module (works from src/ and dist/src/). */
export function defaultWebDist(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, 'package.json')) && dirname(dir) !== dir) dir = dirname(dir);
  return join(dir, 'web', 'dist');
}

/** The built index.html, or null when the web app has not been built. */
export async function readIndex(webDist: string): Promise<Buffer | null> {
  return readFile(join(webDist, 'index.html')).catch(() => null);
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
  res.end('{"error":"not found"}');
}

/** Serve `<webDist>/assets/<name>`; `rawName` is the still-percent-encoded rest of the URL path. */
export async function serveAsset(webDist: string, rawName: string, res: ServerResponse): Promise<void> {
  let name: string;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    return notFound(res);
  }
  // Assets are flat: any separator, dot segment or NUL (also after decoding) is an escape attempt.
  if (!name || name.includes('/') || name.includes('\\') || name.includes('\0') || name.startsWith('.')) {
    return notFound(res);
  }
  const type = TYPES[name.slice(name.lastIndexOf('.')).toLowerCase()];
  const root = resolve(webDist, 'assets');
  const file = resolve(root, name);
  if (!type || !file.startsWith(root + sep)) return notFound(res);
  const body = await readFile(file).catch(() => null);
  if (!body) return notFound(res);
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': body.length,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=31536000, immutable',
  });
  res.end(body);
}

/**
 * Headers for the app shell (index.html). The CSP is report-only for now (browser console, no
 * report endpoint). /ui/classic deliberately gets none: its page is inline scripts and styles.
 */
export const APP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self'; " +
  "font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";
export const APP_HEADERS = {
  'Content-Security-Policy-Report-Only': APP_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};

export const WEB_NOT_BUILT_HTML =
  '<!doctype html><meta charset="utf-8"><title>Second Brain</title>' +
  '<p style="font-family:system-ui;padding:2rem">The web app is not built (web/dist/index.html is missing). ' +
  'Run <code>npm ci &amp;&amp; npm run build</code> in <code>web/</code>, or use <a href="/ui/classic">/ui/classic</a>.</p>';
