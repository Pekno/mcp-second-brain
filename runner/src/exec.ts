import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * The WHOLE environment a program the runner starts gets (ffmpeg, ffprobe, yt-dlp, the Python
 * helpers, and the Claude CLI plus its token): OS basics only. An allow-list, because the runner's
 * own env holds the vault API key, the /mcp client secret and the ntfy token, and these programs
 * parse videos and pages taken from the internet. It also keeps ANTHROPIC_API_KEY out of the CLI.
 * SystemRoot/TEMP/TMP only exist on Windows (a developer's machine; the runner ships as a container).
 * shortcut: a child still runs as the runner's own user, so it could read the runner's environment
 *   from /proc and the token files under STATE_DIR. Closing that needs the tools under another
 *   user or in another container.
 */
const CHILD_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TERM', 'SystemRoot', 'TEMP', 'TMP'];
export function toolEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_KEYS) {
    if (parent[key] !== undefined) env[key] = parent[key];
  }
  return env;
}

const execFileP = promisify(execFile);

/** Runs a binary in that environment, rejecting on a non-zero exit. The default of every injectable `Exec`. */
export const toolExec = (file: string, args: string[], opts: { timeout: number; maxBuffer?: number }): Promise<{ stdout: string; stderr: string }> =>
  execFileP(file, args, { ...opts, encoding: 'utf8', env: toolEnv() });
