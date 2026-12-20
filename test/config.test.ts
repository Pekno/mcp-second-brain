import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/brain/config.js';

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

  it('DIGEST_SUMMARY defaults off when the runner briefing is scheduled, on otherwise', () => {
    const load = (v?: string, briefing?: string) =>
      loadConfig({ DIGEST_SUMMARY: v, BRIEFING_TIME: briefing } as NodeJS.ProcessEnv).config
        .DIGEST_SUMMARY;
    expect(load(undefined)).toBe(true); // no briefing → the digest is the only summary
    expect(load('', '')).toBe(true); // compose ${VAR:-} empties count as unset
    expect(load(undefined, '07:00')).toBe(false); // briefing scheduled → it replaces the summary
    expect(load('', '07:00')).toBe(false);
    expect(load('true', '07:00')).toBe(true); // explicit value always wins
    expect(load('false')).toBe(false);
    expect(load('0')).toBe(false);
    expect(() => load('nope')).toThrow(/DIGEST_SUMMARY/);
  });

  it('gcal is available only with the OAuth client id, secret and refresh token', () => {
    const gcal = (env: Record<string, string>) => loadConfig(env as NodeJS.ProcessEnv).available.gcal;
    expect(gcal({})).toBe(false);
    expect(gcal({ GCAL_CLIENT_ID: 'id', GCAL_CLIENT_SECRET: 's' })).toBe(false);
    expect(gcal({ GCAL_CLIENT_ID: 'id', GCAL_CLIENT_SECRET: 's', GCAL_REFRESH_TOKEN: 'r' })).toBe(true);
  });

  it('requires OAuth for http transport', () => {
    expect(() => loadConfig({ MCP_TRANSPORT: 'http' } as NodeJS.ProcessEnv)).toThrow(
      /OAUTH_ISSUER/,
    );
  });

  it('refuses an http issuer, except a loopback address', () => {
    const issuer = (OAUTH_ISSUER: string) => () =>
      loadConfig({ OAUTH_ISSUER, OAUTH_RESOURCE: 'https://brain.example.com/mcp' } as NodeJS.ProcessEnv);
    expect(issuer('http://auth.example.com')).toThrow(/https/);
    expect(issuer('http://localhost.evil.example')).toThrow(/https/);
    expect(issuer('http://127.0.0.1:4000')).not.toThrow();
    expect(issuer('http://localhost:4000/realms/x')).not.toThrow();
    expect(issuer('https://auth.example.com')).not.toThrow();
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
