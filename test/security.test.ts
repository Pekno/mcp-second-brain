import { describe, it, expect } from 'vitest';
import {
  normalizeVaultPath,
  isSafeVaultPath,
  scanForSecrets,
  assertExternalSendAllowed,
  SecurityError,
} from '../src/brain/security.js';

describe('normalizeVaultPath — path safety (the hard gate)', () => {
  it('accepts a plain relative path', () => {
    expect(normalizeVaultPath('House/_index.md')).toBe('House/_index.md');
  });

  it('normalizes backslashes and a leading slash', () => {
    expect(normalizeVaultPath('\\House\\note.md')).toBe('House/note.md');
    expect(normalizeVaultPath('/House/note.md')).toBe('House/note.md');
  });

  it('rejects traversal', () => {
    expect(() => normalizeVaultPath('../etc/passwd')).toThrow(SecurityError);
    expect(() => normalizeVaultPath('House/../../secret')).toThrow(/traversal/);
  });

  it('rejects absolute windows paths', () => {
    expect(() => normalizeVaultPath('C:/Users/x')).toThrow(/Absolute/);
  });

  it('rejects null bytes', () => {
    expect(() => normalizeVaultPath('House/\0note.md')).toThrow(/null byte/);
  });

  it('blocks _Private/ whatever the spelling a case-insensitive filesystem would accept', () => {
    for (const p of ['_private/secrets.md', '_PRIVATE/secrets.md', '_Private./secrets.md', '_Private /secrets.md', '_private']) {
      expect(() => normalizeVaultPath(p), p).toThrow(/blocked/);
    }
    expect(() => normalizeVaultPath('Secret/deep/x.md', 'secret/Deep/')).toThrow(/blocked/);
    // A look-alike name is another folder, and an empty prefix blocks nothing.
    expect(normalizeVaultPath('_Private2/x.md')).toBe('_Private2/x.md');
    expect(normalizeVaultPath('Notes/_Private/x.md')).toBe('Notes/_Private/x.md');
    expect(normalizeVaultPath('a.md', '')).toBe('a.md');
  });

  it('blocks _Private/ at the root', () => {
    expect(() => normalizeVaultPath('_Private/secrets.md')).toThrow(/blocked/);
    expect(() => normalizeVaultPath('_Private')).toThrow(/blocked/);
  });

  it('honors a custom private prefix', () => {
    expect(() => normalizeVaultPath('Secret/x.md', 'Secret/')).toThrow(/blocked/);
    expect(normalizeVaultPath('_Private/x.md', 'Secret/')).toBe('_Private/x.md');
  });

  it('isSafeVaultPath is the non-throwing predicate', () => {
    expect(isSafeVaultPath('House/n.md')).toBe(true);
    expect(isSafeVaultPath('_Private/n.md')).toBe(false);
    expect(isSafeVaultPath('../x')).toBe(false);
  });
});

describe('scanForSecrets — outbound redaction', () => {
  it('redacts an AWS access key', () => {
    const r = scanForSecrets('key is AKIAIOSFODNN7EXAMPLE here');
    expect(r.redacted).toBe(true);
    expect(r.clean).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(r.clean).toContain('[REDACTED:aws_access_key]');
  });

  it('redacts a github token and a password assignment', () => {
    const r = scanForSecrets('ghp_abcdefghijklmnopqrstuvwxyz0123456789 and password=hunter2xyz');
    expect(r.clean).toContain('[REDACTED:github_token]');
    expect(r.clean).toContain('[REDACTED:password_assignment]');
  });

  it('redacts a Claude OAuth token and an Anthropic API key', () => {
    const oauth = 'sk-ant-oat01-' + 'aB3_dE-'.repeat(8);
    const api = 'sk-ant-api03-' + 'Zz9-_qQ'.repeat(12);
    const r = scanForSecrets(`runner token ${oauth} and key ${api}.`);
    expect(r.clean).toBe('runner token [REDACTED:anthropic_key] and key [REDACTED:anthropic_key].');
    expect(scanForSecrets('placeholder sk-ant-oat01-… in the docs').redacted).toBe(false);
  });

  it('redacts a PEM private key block', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBg\n-----END PRIVATE KEY-----';
    const r = scanForSecrets(`before ${pem} after`);
    expect(r.clean).toContain('[REDACTED:pem_block]');
    expect(r.clean).not.toContain('MIIBVwIBADANBg');
  });

  it('redacts Google OAuth credentials, bare or in a pasted token JSON', () => {
    // Fake values, assembled so no credential-shaped literal sits in the repo.
    const id = '123456789012-' + 'a'.repeat(32) + '.apps.googleusercontent.com';
    const secret = 'GOCSPX' + '-' + 'Ab1_'.repeat(7);
    const access = 'ya29' + '.' + 'a0Ab9-'.repeat(12);
    const refresh = '1//0' + '4dcU9-x_'.repeat(8);
    const note = `ID Client\n${id}\nSecret\n${secret}\n\n{\n  "access_token": "${access}",\n  "expires_in": 3599,\n  "token_type": "Bearer",\n  "refresh_token": "${refresh}"\n}`;
    const r = scanForSecrets(note);
    for (const v of [secret, access, refresh]) expect(r.clean).not.toContain(v);
    expect(r.clean).toContain('"expires_in": 3599'); // a number that is no credential stays
    expect(r.clean).toContain('"token_type": "Bearer"');
    expect(r.findings.map((f) => f.rule).sort()).toEqual(['google_access_token', 'google_client_secret', 'google_refresh_token']);
    const js = scanForSecrets('"client_secret": "' + 'Zz9'.repeat(8) + '"');
    expect(js.clean).not.toContain('Zz9');
    expect(js.findings).toEqual([{ rule: 'password_assignment', count: 1 }]);
    expect(scanForSecrets('max_tokens: 4096 and refresh_token_expires_in: 604799').redacted).toBe(false);
  });

  it('leaves ordinary prose untouched', () => {
    const text = 'The quick brown fox jumps over the lazy dog.';
    const r = scanForSecrets(text);
    expect(r.redacted).toBe(false);
    expect(r.clean).toBe(text);
  });

  it('does not redact an alpha key:value that merely looks like a credential line', () => {
    const r = scanForSecrets('token: my-public-design-token-name');
    expect(r.redacted).toBe(false);
    expect(r.clean).toContain('my-public-design-token-name');
  });
});

describe('assertExternalSendAllowed — sensitivity gate', () => {
  it('allows normal topics', () => {
    expect(() => assertExternalSendAllowed('normal', 'search')).not.toThrow();
  });
  it('blocks high topics from leaving the box', () => {
    expect(() => assertExternalSendAllowed('high', 'github search')).toThrow(/high-sensitivity/);
  });
});
