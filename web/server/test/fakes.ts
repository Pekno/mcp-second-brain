import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function listen(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export const MEDIA = Buffer.from(Array.from({ length: 100 }, (_, i) => i));

/**
 * Stands in for the brain's browser API: bearer-only, scope from the token (the IdP's `tokens` map),
 * `/ui/api/me` like the real one, byte ranges on media. Records every request.
 */
export async function startFakeBrain(tokens: Map<string, string>) {
  const seen: Seen[] = [];
  const srv = await listen((req, res) => {
    const entry: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: '' };
    seen.push(entry);
    req.on('data', (c: Buffer) => (entry.body += c.toString()));
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const scope = tokens.get(token);
    const send = (status: number, body: unknown, extra: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extra });
      res.end(JSON.stringify(body));
    };
    if (scope === undefined) return send(401, { error: 'unauthorized' });
    const unscoped = scope.split(' ').includes('mcp:access');
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/ui/api/me') return send(200, { unscoped, scope: unscoped ? null : ['work'] });
    if (req.method === 'POST' && url.pathname.startsWith('/ui/api/veille/')) return req.on('end', () => send(200, { from: 'a', to: 'b' }));
    if (url.pathname === '/ui/api/graph') return send(200, { scope, query: url.search });
    if ((req.url ?? '').startsWith('/ui/media/')) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
      if (!m) {
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': MEDIA.length, 'Accept-Ranges': 'bytes' });
        return void res.end(MEDIA);
      }
      const start = Number(m[1]);
      const end = m[2] ? Number(m[2]) : MEDIA.length - 1;
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${MEDIA.length}`,
        'Accept-Ranges': 'bytes',
      });
      return void res.end(MEDIA.subarray(start, end + 1));
    }
    send(404, { error: 'not found' });
  });
  return { ...srv, seen };
}

export async function startFakeRunner() {
  const seen: Seen[] = [];
  const srv = await listen((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('runner-page');
    });
  });
  return { ...srv, seen };
}
