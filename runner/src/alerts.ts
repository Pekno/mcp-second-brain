import type { JobResult } from './jobs/types.js';
import type { RunnerConfig } from './config.js';

/**
 * Run alerting: decides WHEN a finished run is worth a push and turns its raw error into
 * something actionable on a phone ("reconnect Claude", not a 500-char CLI dump). Pure —
 * the scheduler owns delivery (notify) and state; this owns the policy and the wording.
 *
 * Policy, per job: push the FIRST failure of a streak (the moment something needs you), a
 * failure whose error CHANGED (a different problem), and one reminder at the threshold —
 * then stay quiet until it recovers, so an hourly job stuck on the same error is one alert,
 * not 24. The recovery itself is pushed (low priority): it confirms a reconnect worked.
 * Warnings (a run that succeeded degraded, e.g. the brain's topic folder differing from the runner's) push every run —
 * reserve them for things a human must fix.
 */

export interface Alert {
  title: string;
  body: string;
  tags: string;
  /** ntfy priority: 2 low · 3 default · 4 high. */
  priority: 2 | 3 | 4;
}

/** Ordered: the first matching rule names the fix. Claude rules key off runClaude's own error prefixes. */
const DIAGNOSES: Array<[RegExp, string]> = [
  [
    /Not signed in to Claude|claude failed:.*(OAuth|authenticat|\/login|invalid api key|\b401\b|token (has )?expired)/is,
    'Reconnect Claude: dashboard → Claude → Sign in (or paste a `claude setup-token` token).',
  ],
  [
    /claude failed:.*(usage limit|limit reached|rate.?limit|\b429\b|overloaded|\b529\b)/is,
    'Claude usage limit or overload — nothing to reconnect; the next run retries.',
  ],
  [
    /claude failed: timed out/i,
    'Claude run timed out — usually transient; use Run now on the dashboard to retry.',
  ],
  [
    /no valid Instagram session|LoginRequired|login_required|ChallengeRequired|challenge_required|checkpoint/i,
    'Reconnect Instagram: dashboard → Instagram → Sign in (session expired or a challenge is pending).',
  ],
  [
    /feedback_required|please wait a few minutes|PleaseWaitFewMinutes/i,
    'Instagram is rate-limiting the account — wait a few hours; no reconnect needed.',
  ],
  [
    /YouTube (playlist listing|video lookup|audio download) failed/i,
    'YouTube fetch failed: check YOUTUBE_PLAYLIST is public or unlisted; if YouTube changed again, rebuild the runner image to get a newer yt-dlp.',
  ],
  [
    /GitHub .* failed \((403|429)\)/i,
    'GitHub is rate-limiting the runner: set GITHUB_PAT (read-only) on it, or wait an hour.',
  ],
  [
    /client_credentials|OIDC discovery failed|OIDC metadata|access_denied|invalid_client|unauthorized_client/i,
    "Brain /mcp token refused: check the runner's IdP client (BRAIN_MCP_CLIENT_ID/SECRET, its grant, access to BRAIN_MCP_RESOURCE).",
  ],
  [
    /brain write failed|brain (create_note|update_note|describe_topic) failed/i,
    "Brain write failed: check brain-mcp is reachable (BRAIN_MCP_URL), the runner's IdP client holds mcp:access or mcp:access:<root>, and the topic is registered; then Run now.",
  ],
  [
    /vault (PUT|GET|LIST|DELETE|write)|Obsidian/i,
    'Obsidian Local REST API unreachable or refusing: check Obsidian is running with the plugin enabled, then Run now.',
  ],
  [
    /push to ntfy failed/i,
    'ntfy refused the push: check NTFY_URL / NTFY_TOKEN (write access to the topic). The report itself is in the vault.',
  ],
  [
    /quotes failed/i,
    'Yahoo is refusing quotes (often a temporary IP block) — prices keep their last date until it lifts.',
  ],
  [
    /produced no reports\//i,
    'The audit agent finished without writing its report — check `docker logs brain-runner`.',
  ],
];

/** The one-line fix for an error message; a generic pointer when no rule knows it. */
export function diagnose(message: string | undefined): string {
  const text = message ?? '';
  for (const [pattern, fix] of DIAGNOSES) if (pattern.test(text)) return fix;
  return 'Check the run history on the dashboard and `docker logs brain-runner`.';
}

/**
 * Mask credential-shaped strings before an error leaves the box. Errors carry provider bodies
 * and CLI output verbatim (that is what makes them diagnosable), so they could echo a token.
 */
export function redact(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-…')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1…')
    .replace(/((?:client_secret|password|access_token|refresh_token|sessionid)["']?\s*[=:]\s*["']?)[^\s"'&,}]+/gi, '$1…');
}

/** Where alert taps land: an explicit URL, else the web app's Jobs screen (/ui/jobs). */
export function dashboardUrl(cfg: Pick<RunnerConfig, 'DASHBOARD_PUBLIC_URL' | 'BRAIN_MCP_RESOURCE'>): string | undefined {
  if (cfg.DASHBOARD_PUBLIC_URL) return cfg.DASHBOARD_PUBLIC_URL;
  try {
    return cfg.BRAIN_MCP_RESOURCE ? new URL('/ui/jobs', cfg.BRAIN_MCP_RESOURCE).href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Message + warnings as one line: what the run history stores (so the dashboard shows a degraded
 * run too) and what change detection compares — one shape on both sides, across restarts.
 */
export function runSummary(result: JobResult): string | undefined {
  const parts = [result.message, ...(result.warnings ?? []).map((w) => `⚠ ${w}`)].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

const MAX_ERROR_CHARS = 1000;

function details(result: JobResult): string {
  const lines: string[] = [];
  if (result.message) lines.push(redact(result.message).slice(0, MAX_ERROR_CHARS));
  for (const w of result.warnings ?? []) lines.push(`⚠ ${redact(w).slice(0, MAX_ERROR_CHARS)}`);
  return lines.join('\n');
}

/**
 * The alert for a finished run, or null when it should stay quiet. `prev` is the job's state
 * BEFORE this run: its failure streak and the last run's stored summary (for change detection).
 */
export function runAlert(
  jobId: string,
  prev: { failures: number; message?: string | undefined },
  result: JobResult,
  threshold: number,
): Alert | null {
  const warnings = result.warnings ?? [];
  if (!result.ok) {
    const failures = prev.failures + 1;
    const changed = prev.failures > 0 && (runSummary(result) ?? '') !== (prev.message ?? '');
    if (failures !== 1 && !changed && failures !== threshold) return null;
    return {
      title: failures === 1 ? `${jobId} failed` : `${jobId} failed (${failures} in a row)`,
      body: `${diagnose([result.message, ...warnings].join('\n'))}\n\n${details(result)}`.trim(),
      tags: 'brain,warning',
      priority: 4,
    };
  }
  if (prev.failures > 0) {
    return {
      title: `${jobId} recovered`,
      body: [
        `OK again after ${prev.failures} failed run(s).`,
        warnings.length > 0 ? diagnose(warnings.join('\n')) : '',
        details(result),
      ]
        .filter(Boolean)
        .join('\n\n'),
      tags: 'brain,white_check_mark',
      priority: warnings.length > 0 ? 3 : 2,
    };
  }
  if (warnings.length > 0) {
    return {
      title: `${jobId} needs attention`,
      body: `${diagnose(warnings.join('\n'))}\n\n${details(result)}`.trim(),
      tags: 'brain,warning',
      priority: 3,
    };
  }
  return null;
}
