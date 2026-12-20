/**
 * Hard security gates, enforced in code (TDD §9). Three concerns:
 *   1. Vault path safety — block traversal, absolute paths, null bytes, `_Private/`.
 *   2. Outbound secret scanning — redact tokens/keys/passwords before they leave.
 *   3. Sensitivity gating — `high` topics may answer locally but never leave the box.
 */

export class SecurityError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SecurityError';
  }
}

// ── 1. Vault path safety ─────────────────────────────────────────────────────

/**
 * Normalize a vault-relative path to forward-slash POSIX form and reject anything
 * that could escape the vault or reach a private area. Returns the clean path.
 */
export function normalizeVaultPath(input: string, privatePrefix = '_Private/'): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw new SecurityError('invalid_path', 'Path must be a non-empty string');
  }
  if (input.includes('\0')) {
    throw new SecurityError('invalid_path', 'Path contains a null byte');
  }

  // Unify separators, strip a leading slash (vault paths are relative).
  let p = input.replace(/\\/g, '/').replace(/^\/+/, '');

  // Absolute Windows path like C:/... is never a vault path.
  if (/^[a-zA-Z]:\//.test(p)) {
    throw new SecurityError('invalid_path', 'Absolute paths are not allowed');
  }

  const segments = p.split('/');
  if (segments.some((s) => s === '..')) {
    throw new SecurityError('invalid_path', 'Path traversal (..) is not allowed');
  }
  // Collapse '.' and empty segments.
  p = segments.filter((s) => s !== '.' && s !== '').join('/');
  if (p === '') {
    throw new SecurityError('invalid_path', 'Path resolves to an empty location');
  }

  // Compared the way a case-insensitive filesystem (Windows, macOS) resolves names, so `_private/` or
  // `_Private./` cannot reach the folder the exact spelling is refused for.
  // shortcut: Windows 8.3 short names (`LONGPR~1`) are not folded; the default `_Private` has none
  // (8 characters). Fold them here if a longer prefix is used on a Windows-hosted vault.
  const prefix = privatePrefix.replace(/\\/g, '/').split('/').map(foldSegment).filter(Boolean);
  const folded = p.split('/').map(foldSegment);
  if (prefix.length > 0 && prefix.every((s, i) => folded[i] === s)) {
    throw new SecurityError('private_blocked', `Access to '${privatePrefix}' is blocked`);
  }

  return p;
}

/** A path segment as Windows and macOS compare it: case and Unicode form ignored, trailing dots and spaces dropped. */
function foldSegment(segment: string): string {
  return segment.normalize('NFC').toLowerCase().replace(/[. ]+$/, '');
}

/** Predicate form for filtering search results without throwing. */
export function isSafeVaultPath(input: string, privatePrefix = '_Private/'): boolean {
  try {
    normalizeVaultPath(input, privatePrefix);
    return true;
  } catch {
    return false;
  }
}

// ── 2. Outbound secret scanning ──────────────────────────────────────────────

interface SecretRule {
  name: string;
  pattern: RegExp;
}

const SECRET_RULES: SecretRule[] = [
  { name: 'aws_access_key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'github_token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { name: 'slack_token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  // Before openai_key: `sk-ant-…` carries dashes/underscores, which that rule's charset stops at.
  { name: 'anthropic_key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'openai_key', pattern: /\bsk-[A-Za-z0-9]{20,}\b/g },
  { name: 'bearer_token', pattern: /\b[Bb]earer\s+[A-Za-z0-9._-]{20,}\b/g },
  // Google OAuth: client secret, access token, refresh token (also pasted bare, on their own line).
  { name: 'google_client_secret', pattern: /\bGOCSPX-[A-Za-z0-9_-]{20,}/g },
  { name: 'google_access_token', pattern: /\bya29\.[A-Za-z0-9._-]{20,}/g },
  { name: 'google_refresh_token', pattern: /\b1\/\/0[A-Za-z0-9_-]{20,}/g },
  // Value must contain a digit — drops false positives on alpha key:value prose/frontmatter
  // (e.g. `token: my-public-design-token-name`) while still catching real `pwd=hunter2xyz` secrets.
  // The key may carry a prefix (`access_token`, `client_secret`) and a closing quote (JSON).
  { name: 'password_assignment', pattern: /\b[\w-]*?(?:password|passwd|pwd|secret|token|api[_-]?key)["']?\s*[:=]\s*(?=\S*\d)\S{6,}/gi },
  { name: 'pem_block', pattern: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g },
];

export interface SecretFinding {
  rule: string;
  count: number;
}

export interface ScanResult {
  clean: string;
  findings: SecretFinding[];
  redacted: boolean;
}

/**
 * Scan outbound text for secrets. Matched secrets are replaced with
 * `[REDACTED:<rule>]`. Returns the cleaned text plus a summary of what was hit.
 *
 * Only precise, credential-shaped patterns redact (SECRET_RULES). A generic high-entropy pass was
 * removed: it corrupted legitimate note content — git SHAs, hashes, base64 images, kebab slugs —
 * which is the opposite of this tool's job. The named rules are the load-bearing coverage.
 */
export function scanForSecrets(text: string): ScanResult {
  if (!text) return { clean: text, findings: [], redacted: false };
  let clean = text;
  const counts = new Map<string, number>();

  for (const { name, pattern } of SECRET_RULES) {
    clean = clean.replace(pattern, () => {
      counts.set(name, (counts.get(name) ?? 0) + 1);
      return `[REDACTED:${name}]`;
    });
  }

  const findings = [...counts.entries()].map(([rule, count]) => ({ rule, count }));
  return { clean, findings, redacted: findings.length > 0 };
}

// ── 3. Sensitivity gate ──────────────────────────────────────────────────────

export type Sensitivity = 'normal' | 'high';

/**
 * Guard for any operation that would send content to an external service.
 * `high`-sensitivity topics are usable for local answers but must never leave.
 */
export function assertExternalSendAllowed(sensitivity: Sensitivity, context: string): void {
  if (sensitivity === 'high') {
    throw new SecurityError(
      'sensitivity_blocked',
      `Blocked: '${context}' would send high-sensitivity content to an external service`,
    );
  }
}
