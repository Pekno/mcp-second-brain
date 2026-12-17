import { randomBytes } from 'node:crypto';

/**
 * Server-side sessions. The browser holds only an opaque random id in an HttpOnly cookie; the access
 * token and refresh token never leave this process (no JS can read them, nothing sealed in a cookie
 * to leak or outgrow 4 KB). In memory on purpose: a restart just re-runs the login, which the IdP's
 * own session turns into an instant redirect.
 */
export interface Session {
  id: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  /** ms epoch the access token stops being accepted */
  expiresAt: number;
  /** ms epoch the session itself ends, whatever the tokens do */
  endsAt: number;
  /** Whether the brain says this token is unscoped (global grant); refreshed every minute. */
  grant?: { unscoped: boolean; at: number };
  /** Single-flight guard for a refresh in progress. */
  refreshing?: Promise<boolean>;
}

export const SESSION_COOKIE = 'ui_session';
export const FLOW_COOKIE = 'ui_oidc';
// shortcut: fixed 8h absolute lifetime, re-login is a silent IdP round-trip; sliding expiry if that ever hurts
export const SESSION_TTL_MS = 8 * 3600_000;
const MAX_SESSIONS = 200;

export interface SessionStore {
  create(data: Pick<Session, 'clientId' | 'accessToken' | 'refreshToken' | 'expiresAt'>): Session;
  get(id: string | undefined): Session | undefined;
  delete(id: string): void;
}

export function createSessionStore(now: () => number = Date.now): SessionStore {
  const sessions = new Map<string, Session>();
  return {
    create(data) {
      if (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest); // Map keeps insertion order
      }
      const s: Session = { id: randomBytes(32).toString('base64url'), ...data, endsAt: now() + SESSION_TTL_MS };
      sessions.set(s.id, s);
      return s;
    },
    get(id) {
      if (!id) return undefined;
      const s = sessions.get(id);
      if (s && s.endsAt <= now()) {
        sessions.delete(id);
        return undefined;
      }
      return s;
    },
    delete(id) {
      sessions.delete(id);
    },
  };
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}
