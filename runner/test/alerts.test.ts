import { describe, expect, it } from 'vitest';
import { dashboardUrl, diagnose, redact, runAlert, runSummary } from '../src/alerts.js';
import { describeClaudeFailure } from '../src/claude.js';
import { describeHelperFailure } from '../src/ig.js';

describe('diagnose', () => {
  it('names the account to reconnect from the errors the jobs actually raise', () => {
    expect(diagnose('Not signed in to Claude — open the dashboard and sign in.')).toMatch(/Reconnect Claude/);
    // The IG job reports per-reel failures with the last cause — a signed-out Claude must still surface.
    expect(diagnose('3 reel(s) failed — last error: Not signed in to Claude — open the dashboard')).toMatch(
      /Reconnect Claude/,
    );
    expect(
      diagnose(describeClaudeFailure({ code: 1, stdout: 'OAuth token has expired. Please run /login', message: '' }, 1)),
    ).toMatch(/Reconnect Claude/);
    expect(
      diagnose(describeHelperFailure({ code: 2, stderr: '12:00:00 ERROR   no valid Instagram session — sign in via the dashboard\n', message: '' })),
    ).toMatch(/Reconnect Instagram/);
    expect(diagnose('instagram fetch failed (exit 1): instagrapi.exceptions.LoginRequired: login_required')).toMatch(
      /Reconnect Instagram/,
    );
    expect(diagnose('client_credentials token request failed (400): {"error":"unauthorized_client"}')).toMatch(
      /IdP client/,
    );
    // A brain failure must not send the owner to Obsidian.
    expect(diagnose('brain write failed for Finance/x.md (brain create_note failed (unknown_topic): Unknown topic x — register the topic in the brain first)')).toMatch(/Brain write failed/);
    expect(diagnose('brain create_note failed: HTTP 502 bad gateway')).toMatch(/Brain write failed/);
    expect(diagnose('vault write failed for Finance/x.md (fetch failed) — check the Obsidian Local REST API')).toMatch(
      /Obsidian/,
    );
    // The audit's own warning: names "vault" but must not be mistaken for a vault failure.
    expect(
      diagnose('report push to ntfy failed (HTTP 403 forbidden) — the note is in the vault: Finance/Investments/x.md'),
    ).toMatch(/NTFY_TOKEN/);
  });

  it('a usage limit is not mistaken for an auth failure (a 401 inside a timestamp is not a 401)', () => {
    const msg = describeClaudeFailure({ code: 1, stdout: 'Claude AI usage limit reached|1760401234', message: '' }, 1);
    expect(diagnose(msg)).toMatch(/usage limit/);
    expect(diagnose('something nobody anticipated')).toMatch(/dashboard/);
  });
});

describe('redact', () => {
  it('masks credential-shaped strings before an error leaves the box', () => {
    const out = redact('auth: Bearer eyJhbGciOi.abc-123 token sk-ant-oat01-SECRETSECRET client_secret=s3cret&x=1');
    expect(out).not.toMatch(/eyJhbGciOi|SECRETSECRET|s3cret/);
    expect(out).toContain('x=1');
  });
});

describe('runSummary', () => {
  it('folds warnings into the stored message; nothing to say → undefined', () => {
    expect(runSummary({ ok: true, items: 1, warnings: ['token refused'] })).toBe('⚠ token refused');
    expect(runSummary({ ok: false, items: 0, message: 'boom', warnings: ['w'] })).toBe('boom · ⚠ w');
    expect(runSummary({ ok: true, items: 1 })).toBeUndefined();
  });
});

describe('runAlert', () => {
  const fail = (message: string) => ({ ok: false, items: 0, message });
  const T = 3;

  it('pushes the first failure with its fix, high priority', () => {
    const a = runAlert('instagram-bookmarks', { failures: 0 }, fail('Not signed in to Claude'), T);
    expect(a?.title).toBe('instagram-bookmarks failed');
    expect(a?.priority).toBe(4);
    expect(a?.body).toMatch(/^Reconnect Claude/);
    expect(a?.body).toContain('Not signed in to Claude');
  });

  it('stays quiet on the same error, reminds once at the threshold, speaks again when the error changes', () => {
    expect(runAlert('quotes', { failures: 1, message: 'boom' }, fail('boom'), T)).toBeNull();
    expect(runAlert('quotes', { failures: 2, message: 'boom' }, fail('boom'), T)?.title).toBe(
      'quotes failed (3 in a row)',
    );
    expect(runAlert('quotes', { failures: 3, message: 'boom' }, fail('boom'), T)).toBeNull();
    expect(runAlert('quotes', { failures: 5, message: 'boom' }, fail('other'), T)?.title).toBe(
      'quotes failed (6 in a row)',
    );
  });

  it('announces recovery at low priority — the confirmation that a reconnect worked', () => {
    const a = runAlert('daily-briefing', { failures: 2, message: 'boom' }, { ok: true, items: 1 }, T);
    expect(a?.title).toBe('daily-briefing recovered');
    expect(a?.priority).toBe(2);
    expect(a?.body).toContain('2 failed run(s)');
  });

  it('a degraded success needs attention; a clean one says nothing', () => {
    const warned = runAlert(
      'investment-audit',
      { failures: 0 },
      { ok: true, items: 1, warnings: ['brain /mcp token refused — client_credentials token request failed (401)'] },
      T,
    );
    expect(warned?.title).toBe('investment-audit needs attention');
    expect(warned?.body).toMatch(/^Brain \/mcp token refused/);
    expect(runAlert('investment-audit', { failures: 0 }, { ok: true, items: 1 }, T)).toBeNull();
  });

  it('never ships a credential in the body', () => {
    const a = runAlert('x', { failures: 0 }, fail('claude failed: exit 1 · Bearer abc.def.ghi rejected'), T);
    expect(a?.body).not.toContain('abc.def.ghi');
  });
});

describe('dashboardUrl', () => {
  it('explicit wins; else derived from the brain public URL; else none', () => {
    expect(dashboardUrl({ DASHBOARD_PUBLIC_URL: 'https://x.example/r/', BRAIN_MCP_RESOURCE: '' })).toBe(
      'https://x.example/r/',
    );
    expect(dashboardUrl({ DASHBOARD_PUBLIC_URL: '', BRAIN_MCP_RESOURCE: 'https://brain.example.com/mcp' })).toBe(
      'https://brain.example.com/ui/runner/',
    );
    expect(dashboardUrl({ DASHBOARD_PUBLIC_URL: '', BRAIN_MCP_RESOURCE: '' })).toBeUndefined();
    expect(dashboardUrl({ DASHBOARD_PUBLIC_URL: '', BRAIN_MCP_RESOURCE: 'not a url' })).toBeUndefined();
  });
});
