import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { ServerResponse } from 'node:http';

/**
 * Static files of the built app (Vite output). `index.html` is served behind the session gate by
 * app.ts, `/ui/assets/*` here without one (hashed, public bundle files — nothing in them is data).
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

/** The built index.html, or null when the app has not been built. */
export async function readIndex(webDist: string): Promise<Buffer | null> {
  return readFile(join(webDist, 'index.html')).catch(() => null);
}

export function notFound(res: ServerResponse): void {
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
 * Headers for the app shell (index.html). The CSP is enforced: a script, style or request the app does
 * not serve itself is blocked by the browser, so injected markup cannot run or send data out.
 * Everything is `'self'` but one frame: YouTube's no-cookie player, which the Veille screen loads when play is pressed.
 * The one hash in `style-src` is that of an EMPTY <style> tag: the page transition (motion's `popLayout`) adds one and
 * fills it through script, which the policy does not govern. A <style> tag that carries any text stays blocked.
 */
const EMPTY_STYLE_TAG = "'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='";
export const APP_CSP =
  `default-src 'self'; script-src 'self'; style-src 'self' ${EMPTY_STYLE_TAG}; img-src 'self' data: blob:; media-src 'self'; ` +
  "font-src 'self'; connect-src 'self'; frame-src https://www.youtube-nocookie.com; object-src 'none'; base-uri 'self'; " +
  "frame-ancestors 'none'; form-action 'self'";
export const APP_HEADERS = {
  'Content-Security-Policy': APP_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};

export const WEB_NOT_BUILT_HTML =
  '<!doctype html><meta charset="utf-8"><title>Second Brain</title>' +
  '<p style="font-family:system-ui;padding:2rem">The web app is not built (dist/index.html is missing). ' +
  'Run <code>npm ci &amp;&amp; npm run build</code> in <code>web/</code>.</p>';
