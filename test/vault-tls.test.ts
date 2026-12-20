import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetch } from 'undici';
import { vaultAgent, CERT_SHA256 } from '../src/brain/vault-tls.js';

// A throwaway self-signed certificate made for this test only (CN=vault-tls-test): it protects nothing.
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgeLGyqsinhAvUBzmn
rUTCHpl3XqpyhRuTbFS0/EOEJmihRANCAAQiOlK2LDR0Y+QQYl6LQ/paZ54aeevw
gxmJNmjvDb/y+ck0ayJ+z6XR7VHF+jLMRdjmpa15IRYJ3907xiixi3tC
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIBiDCCAS+gAwIBAgIUdaITrtfLRQvtu2+179NYo56LVh4wCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOdmF1bHQtdGxzLXRlc3QwIBcNMjYxMjIwMTQxMDE0WhgPMjEy
NjExMjYxNDEwMTRaMBkxFzAVBgNVBAMMDnZhdWx0LXRscy10ZXN0MFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAEIjpStiw0dGPkEGJei0P6WmeeGnnr8IMZiTZo7w2/
8vnJNGsifs+l0e1RxfoyzEXY5qWteSEWCd/dO8YosYt7QqNTMFEwHQYDVR0OBBYE
FGnteOdLxFBnyURWgUcmRxkmQ6hgMB8GA1UdIwQYMBaAFGnteOdLxFBnyURWgUcm
RxkmQ6hgMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIgSaJoMH52
GI1ha1UZIx1wxmuRlqN4BXjiGyUwvhxjzUECICa+kCmod8IbqIPwnUDZgfYW16pD
Jk3ND0Qv+RJHVoJU
-----END CERTIFICATE-----`;
const FINGERPRINT = '51:61:49:93:19:B5:AA:FD:D5:2C:89:59:58:5C:7A:FD:7A:06:2D:4F:92:78:33:55:7B:A0:4A:DD:50:63:4F:04';

describe('vaultAgent (certificate pin)', () => {
  let server: https.Server;
  let url: string;
  let seen: (string | undefined)[];

  beforeAll(async () => {
    server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
      seen.push(req.headers.authorization);
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));

  const get = (pin?: string) => {
    seen = [];
    return fetch(url, { dispatcher: vaultAgent(pin), headers: { Authorization: 'Bearer the-vault-key' } });
  };

  it('accepts the pinned certificate, with or without colons, any case', async () => {
    expect(await (await get(FINGERPRINT)).text()).toBe('ok');
    expect(await (await get(FINGERPRINT.replace(/:/g, '').toLowerCase())).text()).toBe('ok');
    expect(seen).toEqual(['Bearer the-vault-key']);
  });

  it('refuses another certificate before the API key is sent', async () => {
    const other = FINGERPRINT.replace(/^51/, '52');
    await expect(get(other)).rejects.toMatchObject({ cause: { message: expect.stringContaining('OBSIDIAN_CERT_SHA256') } });
    expect(seen).toEqual([]); // the server never saw a request, so never the key
    // Twice in a row on one agent: no resumed session slips past the check.
    const agent = vaultAgent(other);
    for (let i = 0; i < 2; i++) await expect(fetch(url, { dispatcher: agent })).rejects.toThrow();
    expect(seen).toEqual([]);
  });

  it('without a pin, the self-signed certificate is accepted as before', async () => {
    expect(await (await get()).text()).toBe('ok');
  });

  it('a pin on a plain-http address refuses the connection', async () => {
    await expect(fetch(url.replace('https:', 'http:'), { dispatcher: vaultAgent(FINGERPRINT) })).rejects.toThrow();
  });

  it('the env format is 64 hex digits, colons optional', () => {
    expect(CERT_SHA256.test(FINGERPRINT)).toBe(true);
    expect(CERT_SHA256.test(FINGERPRINT.replace(/:/g, ''))).toBe(true);
    expect(CERT_SHA256.test(FINGERPRINT.slice(3))).toBe(false);
    expect(CERT_SHA256.test('sha256/abc')).toBe(false);
  });
});
