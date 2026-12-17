import { describe, it, expect } from 'vitest';
import { loadWebConfig } from './config.js';

const base = {
  OAUTH_ISSUER: 'https://auth.example.com',
  OAUTH_RESOURCE: 'https://brain.example.com/mcp',
  OAUTH_AUDIENCE: 'brain-ui, work-ui',
  BRAIN_URL: 'http://brain-mcp:8765/',
};

describe('web config', () => {
  it('derives origin, callback and client ids; empty compose keys count as unset', () => {
    const cfg = loadWebConfig({ ...base, RUNNER_URL: '', OAUTH_JWKS_URI: '' } as NodeJS.ProcessEnv);
    expect(cfg).toMatchObject({
      clientIds: ['brain-ui', 'work-ui'],
      origin: 'https://brain.example.com',
      redirectUri: 'https://brain.example.com/ui/callback',
      brainUrl: 'http://brain-mcp:8765',
      runnerUrl: undefined,
      port: 8780,
    });
  });

  it('refuses a missing or malformed setting, and a URL-only audience (no client id to sign in as)', () => {
    expect(() => loadWebConfig({ ...base, BRAIN_URL: undefined } as unknown as NodeJS.ProcessEnv)).toThrow(/BRAIN_URL/);
    expect(() => loadWebConfig({ ...base, OAUTH_ISSUER: 'nope' } as NodeJS.ProcessEnv)).toThrow(/OAUTH_ISSUER/);
    expect(() => loadWebConfig({ ...base, OAUTH_AUDIENCE: 'https://brain.example.com/mcp' } as NodeJS.ProcessEnv)).toThrow(/client id/);
    expect(() => loadWebConfig({ ...base, OAUTH_AUDIENCE: undefined } as unknown as NodeJS.ProcessEnv)).toThrow(/client id/);
  });
});
