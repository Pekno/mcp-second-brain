import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { toolEnv, toolExec } from '../src/exec.js';

const SECRETS = {
  OBSIDIAN_API_KEY: 'vault-key',
  BRAIN_MCP_CLIENT_SECRET: 's3cret',
  BRAIN_MCP_TOKEN: 'brain-token',
  NTFY_TOKEN: 'ntfy',
  GITHUB_PAT: 'pat',
  CLAUDE_CODE_OAUTH_TOKEN: 'claude-token',
};

describe('the environment of a program the runner starts', () => {
  afterEach(() => {
    for (const k of Object.keys(SECRETS)) delete process.env[k];
  });

  it('toolEnv keeps OS basics and drops everything else', () => {
    expect(toolEnv({ PATH: '/usr/bin', HOME: '/home/node', TZ: 'Europe/Paris', ...SECRETS, SOMETHING_NEW: 'x' })).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/node',
      TZ: 'Europe/Paris',
    });
  });

  it('a real child started through toolExec sees none of the runner secrets', async () => {
    Object.assign(process.env, SECRETS);
    const { stdout } = await toolExec(process.execPath, ['-e', 'console.log(JSON.stringify(process.env))'], { timeout: 30_000 });
    const seen = JSON.parse(stdout) as Record<string, string>;
    for (const k of Object.keys(SECRETS)) expect(seen[k], k).toBeUndefined();
    expect(JSON.stringify(seen)).not.toMatch(/vault-key|s3cret|brain-token|claude-token/);
    expect(seen.PATH ?? seen.Path).toBeTruthy(); // still able to find its tools
  });

  it('no source file starts a program with the runner\'s own environment', () => {
    const dir = path.resolve('src');
    const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
    for (const f of files) {
      const text = readFileSync(path.join(dir, f), 'utf8');
      // execFile lives in exec.ts (toolExec) and claude.ts (the CLI, with childEnv) only.
      if (!/^(exec|claude)\.ts$/.test(f)) {
        const imported = /import \{([^}]*)\} from 'node:child_process'/.exec(text)?.[1] ?? '';
        expect(imported.replace(/\bspawn\b|type \w+|[\s,]/g, ''), `${f}: starts a program without toolExec`).toBe('');
      }
      for (const m of text.matchAll(/\bspawn\(/g)) {
        expect(text.slice(m.index, m.index + 500), `${f}: spawn without env`).toMatch(/env: toolEnv\(\)/);
      }
    }
  });
});
