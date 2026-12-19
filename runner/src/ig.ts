import path from 'node:path';
import readline from 'node:readline';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { log } from './log.js';
import type { RunnerConfig } from './config.js';

const execFileP = promisify(execFile);

/**
 * TS side of the Python seam. helpers/ig_fetch.py owns Instagram (instagrapi); this module
 * owns the contract: zod-validated JSON out of `fetch`/`check`, and a line-oriented driver
 * for the dashboard's guided `login` (credentials go over stdin — never argv, never env).
 */

export const ReelSchema = z.object({
  pk: z.string(),
  code: z.string(),
  caption: z.string(),
  author: z.string(),
  taken_at: z.string(),
  file: z.string(),
});
export type Reel = z.infer<typeof ReelSchema>;

const helperPath = (): string => path.resolve('helpers/ig_fetch.py');
const igStateDir = (cfg: Pick<RunnerConfig, 'STATE_DIR'>): string => path.join(cfg.STATE_DIR, 'ig');

/**
 * What a failed helper run says, minus the noise. execFile's own message is the full command line
 * plus ALL of stderr; the cause is at the tail — Python's final traceback line, or the helper's
 * last log line ("no valid Instagram session …") — so keep that, plus the exit status.
 */
export function describeHelperFailure(err: { code?: number | string; killed?: boolean; stderr?: string; message: string }): string {
  const status = err.killed ? 'timed out' : err.code !== undefined ? `exit ${err.code}` : '';
  const tail = (err.stderr ?? '').split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ');
  return `instagram fetch failed${status ? ` (${status})` : ''}: ${(tail || err.message).slice(0, 500)}`;
}

/** Run the fetch mode: download new reels, return validated metadata. Long timeout — CDN pacing is slow by design. */
export async function fetchReels(
  cfg: Pick<RunnerConfig, 'PYTHON_BIN' | 'STATE_DIR' | 'SCAN_AMOUNT' | 'SCAN_MAX_PAGES'>,
  outDir: string,
  skipFile: string,
): Promise<Reel[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileP(
      cfg.PYTHON_BIN,
      [
        helperPath(), 'fetch',
        '--state', igStateDir(cfg),
        '--out', outDir,
        '--skip', skipFile,
        '--max', String(cfg.SCAN_AMOUNT),
        '--max-pages', String(cfg.SCAN_MAX_PAGES),
      ],
      { timeout: 45 * 60_000, maxBuffer: 10 * 1024 * 1024, encoding: 'utf8' },
    ));
  } catch (e) {
    throw new Error(describeHelperFailure(e as Parameters<typeof describeHelperFailure>[0]));
  }
  return z.array(ReelSchema).parse(JSON.parse(stdout));
}

/** One reel's caption, asked of Instagram by its code: what a re-import needs and the vault does not keep. */
export async function reelCaption(cfg: Pick<RunnerConfig, 'PYTHON_BIN' | 'STATE_DIR'>, code: string): Promise<string> {
  try {
    const { stdout } = await execFileP(cfg.PYTHON_BIN, [helperPath(), 'info', '--state', igStateDir(cfg), '--code', code], {
      timeout: 2 * 60_000,
      encoding: 'utf8',
    });
    return z.object({ caption: z.string() }).parse(JSON.parse(stdout)).caption;
  } catch (e) {
    throw new Error(describeHelperFailure(e as Parameters<typeof describeHelperFailure>[0]));
  }
}

/** True + username when the persisted session is alive (dashboard health). */
export async function checkSession(
  cfg: Pick<RunnerConfig, 'PYTHON_BIN' | 'STATE_DIR'>,
): Promise<{ ok: boolean; username?: string }> {
  try {
    const { stdout } = await execFileP(cfg.PYTHON_BIN, [helperPath(), 'check', '--state', igStateDir(cfg)], {
      timeout: 60_000,
      encoding: 'utf8',
    });
    return JSON.parse(stdout) as { ok: boolean; username?: string };
  } catch {
    return { ok: false };
  }
}

type HelperLine =
  | { status: 'code_required'; kind: '2fa' | 'challenge' }
  | { status: 'ok'; username?: string }
  | { status: 'error'; message?: string };

/**
 * One guided sign-in at a time (single-user dashboard). Credentials are written straight
 * to the child's stdin and dropped; only session.json comes out the other side.
 */
export class IgLoginSession {
  private child: ChildProcessWithoutNullStreams | null = null;

  constructor(private readonly cfg: Pick<RunnerConfig, 'PYTHON_BIN' | 'STATE_DIR'>) {}

  get active(): boolean {
    return this.child !== null;
  }

  async start(creds: { username: string; password: string } | { sessionid: string }): Promise<HelperLine> {
    if (this.child) this.abort();
    const child = spawn(this.cfg.PYTHON_BIN, [helperPath(), 'login', '--state', igStateDir(this.cfg)], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stderr.on('data', (d: Buffer) =>
      // Helper stderr is operational logging only (never credentials) — relay it.
      d.toString().split('\n').filter(Boolean).forEach((l) => log.info('ig login', { line: l })),
    );
    child.on('close', () => {
      if (this.child === child) this.child = null;
    });

    // Queue stdout lines so start() and submitCode() each consume the next protocol message.
    const rl = readline.createInterface({ input: child.stdout });
    const pending: Array<(l: HelperLine) => void> = [];
    const buffered: HelperLine[] = [];
    rl.on('line', (raw) => {
      try {
        const parsed = JSON.parse(raw) as HelperLine;
        const waiter = pending.shift();
        if (waiter) waiter(parsed);
        else buffered.push(parsed);
      } catch {
        /* non-JSON noise — ignore */
      }
    });
    const nextLine = (): Promise<HelperLine> =>
      buffered.length > 0
        ? Promise.resolve(buffered.shift() as HelperLine)
        : new Promise<HelperLine>((resolve) => {
            pending.push(resolve);
            // Resolve (don't reject) on exit/timeout so callers get a reportable error line.
            child.once('close', () => resolve({ status: 'error', message: 'login helper exited' }));
            setTimeout(() => resolve({ status: 'error', message: 'login timed out' }), 120_000).unref();
          });
    this.next = nextLine;

    child.stdin.write(JSON.stringify(creds) + '\n');
    return this.next();
  }

  private next: () => Promise<HelperLine> = () => Promise.reject(new Error('no login in progress'));

  async submitCode(code: string): Promise<HelperLine> {
    if (!this.child) throw new Error('no login in progress');
    this.child.stdin.write(JSON.stringify({ code }) + '\n');
    return this.next();
  }

  abort(): void {
    this.child?.kill();
    this.child = null;
  }
}
