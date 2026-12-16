import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative, sep } from 'node:path';

// src/brain is the knowledge system: it must not know about MCP, HTTP, or the parts that wrap it.
const SRC = resolve(__dirname, '..', 'src');
const BRAIN = join(SRC, 'brain');
const FORBIDDEN_PKG = /^(@modelcontextprotocol\/|node:http$|node:https$|http$|https$|express$)/;
const FORBIDDEN_DIRS = [join(SRC, 'mcp'), join(SRC, 'web')];
// The top-level entry points wire the transports: importing one would pull node:http in transitively.
const FORBIDDEN_FILES = ['index', 'http', 'oauth'].map((n) => join(SRC, n));

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** Every module specifier a file imports/exports from (static and dynamic). */
export function specifiers(source: string): string[] {
  const re = /(?:from\s*|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;
  return [...source.matchAll(re)].map((m) => m[1]!);
}

export function violations(file: string, source: string): string[] {
  return specifiers(source).filter((spec) => {
    if (FORBIDDEN_PKG.test(spec)) return true;
    if (!spec.startsWith('.')) return false;
    const target = resolve(dirname(file), spec);
    return (
      FORBIDDEN_DIRS.some((d) => target === d || target.startsWith(d + sep)) ||
      FORBIDDEN_FILES.includes(target.replace(/\.[jt]s$/, ''))
    );
  });
}

describe('architecture: src/brain stays free of transport and presentation', () => {
  it('detects a violation (self-check)', () => {
    const f = join(BRAIN, 'x.ts');
    expect(violations(f, "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';")).toHaveLength(1);
    expect(violations(f, "import http from 'node:http';")).toHaveLength(1);
    expect(violations(f, "import { ui } from '../web/ui.js';")).toHaveLength(1);
    expect(violations(f, "export * from '../mcp/tools/notes.js';")).toHaveLength(1);
    expect(violations(f, "import { startHttpServer } from '../http.js';")).toHaveLength(1);
    expect(violations(f, "import { x } from './taxonomy/store.js';")).toHaveLength(0);
  });

  it('no file under src/brain imports the MCP SDK, http, src/mcp or src/web', () => {
    const bad = walk(BRAIN).flatMap((f) =>
      violations(f, readFileSync(f, 'utf8')).map((s) => `${relative(SRC, f)} -> ${s}`),
    );
    expect(bad).toEqual([]);
  });
});
