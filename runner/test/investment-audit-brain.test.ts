import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The Claude run is replaced by one that writes the day's report, like the real agent does.
vi.mock('../src/claude.js', async (original) => ({
  ...(await original<typeof import('../src/claude.js')>()),
  runClaude: vi.fn(async (_p: string, _c: unknown, _a: unknown, _t: unknown, opts: { cwd: string }) => {
    await fs.writeFile(path.join(opts.cwd, 'reports', '2026-07-16.md'), '# Audit\n\n## 1. Resume executif\n\nRAS.\n');
    return '';
  }),
}));

import { investmentAuditJob } from '../src/jobs/investment-audit.js';
import { loadConfig } from '../src/config.js';
import { ClaudeAuth } from '../src/claude.js';
import { RunnerDb } from '../src/db.js';
import type { VaultClient } from '../src/vault.js';

afterEach(() => vi.useRealTimers());

/** A brain whose create_note answers per `create`; records every tool call. */
async function run(create: { ok: true } | { code: string; message: string }, failUpdate = false) {
  vi.useFakeTimers({ now: new Date('2026-07-16T19:30:00'), toFake: ['Date'] });
  const db = new RunnerDb(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'runner-db-')), 'runner.db'));
  db.upsertInstrument({ ticker: 'PSP5', name: 'held', isin: '', yahooSymbol: '', bucket: '', role: '', watch: 0 });
  db.addTransaction({ at: '2026-07-01', ticker: 'PSP5', side: 'buy', quantity: 1, unitPrice: 10, fees: 0, note: '' });
  const cfg = loadConfig({
    OBSIDIAN_API_URL: 'https://vault.example:27124',
    OBSIDIAN_API_KEY: 'k',
    INVEST_TIME: '19:30',
    STATE_DIR: await fs.mkdtemp(path.join(os.tmpdir(), 'runner-state-')),
    BRAIN_MCP_TOKEN: 'tok',
  } as NodeJS.ProcessEnv);
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const { params } = JSON.parse(String(init.body)) as { params: { name: string; arguments: Record<string, unknown> } };
    calls.push({ name: params.name, args: params.arguments });
    const reply = (structuredContent: unknown, isError = false) =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError, structuredContent } }));
    if (params.name === 'create_note') {
      return 'ok' in create
        ? reply({ path: 'Finance/Investments/2026-07-16_audit.md' })
        : reply(create, true);
    }
    if (params.name === 'describe_topic') return reply({ sources: { obsidian: { folder: 'Finance/Audits' } } });
    return failUpdate ? reply({ code: 'boom', message: 'nope' }, true) : reply({});
  }) as unknown as typeof fetch;
  const job = investmentAuditJob(cfg, {} as VaultClient, new ClaudeAuth(cfg.STATE_DIR), db, fetchImpl);
  return { job, calls };
}

describe('investment-audit report through the brain', () => {
  it('creates the report note with create_note', async () => {
    const { job, calls } = await run({ ok: true });
    const result = await job.run();
    expect(result).toMatchObject({ ok: true, notes: ['Finance/Investments/2026-07-16_audit.md'] });
    expect(result.warnings).toBeUndefined();
    expect(calls).toEqual([
      {
        name: 'create_note',
        args: {
          topic: 'finance/investissement/audits',
          title: '2026-07-16_audit',
          type: 'report',
          body: '# Audit\n\n## 1. Resume executif\n\nRAS.',
        },
      },
    ]);
  });

  it('target_exists (same-day re-run) updates the note at the topic folder', async () => {
    const { job, calls } = await run({
      code: 'target_exists',
      message: 'A note already exists — change it with update_note', // the path is derived from the topic, not parsed from here
    });
    const result = await job.run();
    expect(result).toMatchObject({ ok: true, notes: ['Finance/Audits/2026-07-16_audit.md'] });
    expect(calls.map((c) => c.name)).toEqual(['create_note', 'describe_topic', 'update_note']);
    // Folder differs from INVEST_VAULT_FOLDER: surfaced as a run warning, not silent.
    expect(result.warnings?.[0]).toMatch(/Finance\/Audits.*INVEST_VAULT_FOLDER \(Finance\/Investments\)/);
    expect(calls[2]!.args).toEqual({ path: 'Finance/Audits/2026-07-16_audit.md', body: '# Audit\n\n## 1. Resume executif\n\nRAS.' });
  });

  it('a failed write says where the report is', async () => {
    const { job } = await run({ code: 'unknown_topic', message: "Unknown topic 'x'" });
    const err = await job.run().catch((e: Error) => e);
    expect(err.message).toMatch(/^brain write failed/);
    expect(err.message).toMatch(/register the topic.*the report IS written, at .*2026-07-16\.md/s);
  });
});
