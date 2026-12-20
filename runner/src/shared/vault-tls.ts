import type { TLSSocket } from 'node:tls';
import { Agent, buildConnector } from 'undici';

/** OBSIDIAN_CERT_SHA256 as accepted from env: 64 hex digits, colons optional (the form `openssl x509 -fingerprint -sha256` prints). */
export const CERT_SHA256 = /^(?:[0-9a-f]{2}:?){32}$/i;

/**
 * The undici Agent for the vault's HTTPS port. The Obsidian Local REST API plugin serves a
 * self-signed certificate, so its chain is never verified. With `pin` (the certificate's SHA-256
 * fingerprint) a connection is refused unless the server presents exactly that certificate, and
 * that happens before any request, so before the API key is sent. Without it, any server on the
 * path is trusted. A pin on a plain-http URL refuses every connection: no certificate, no match.
 */
export function vaultAgent(pin?: string): Agent {
  if (!pin) return new Agent({ connect: { rejectUnauthorized: false } });
  const want = pin.replace(/:/g, '').toLowerCase();
  // No session cache: a resumed TLS session must show its certificate like a new one.
  const connect = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0 });
  return new Agent({
    connect: (opts, callback) =>
      connect(opts, (err, socket) => {
        if (err || !socket) return callback(err ?? new Error('vault connection failed'), null);
        const cert = 'getPeerCertificate' in socket ? (socket as TLSSocket).getPeerCertificate() : undefined;
        if (cert?.fingerprint256?.replace(/:/g, '').toLowerCase() !== want) {
          socket.destroy();
          return callback(new Error('The vault certificate does not match OBSIDIAN_CERT_SHA256'), null);
        }
        callback(null, socket);
      }),
  });
}
