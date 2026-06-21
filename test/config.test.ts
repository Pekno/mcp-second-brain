import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('treats empty-string env values as unset (compose ${VAR:-} pattern)', () => {
    const { config } = loadConfig({
      MCP_TRANSPORT: 'http',
      OAUTH_ISSUER: 'https://auth.example.com',
      OAUTH_RESOURCE: 'https://brain.example.com/mcp',
      OAUTH_JWKS_URI: '', // unset — must NOT trip .url() validation
      PAPERLESS_URL: '', // same latent trap on the pre-existing url fields
    } as NodeJS.ProcessEnv);
    expect(config.OAUTH_JWKS_URI).toBeUndefined();
    expect(config.PAPERLESS_URL).toBeUndefined();
  });

  it('requires OAuth for http transport', () => {
    expect(() => loadConfig({ MCP_TRANSPORT: 'http' } as NodeJS.ProcessEnv)).toThrow(
      /OAUTH_ISSUER/,
    );
  });

  it('requires OAUTH_RESOURCE when OAUTH_ISSUER is set', () => {
    expect(() =>
      loadConfig({
        MCP_TRANSPORT: 'http',
        OAUTH_ISSUER: 'https://auth.example.com',
      } as NodeJS.ProcessEnv),
    ).toThrow(/OAUTH_RESOURCE/);
  });
});
