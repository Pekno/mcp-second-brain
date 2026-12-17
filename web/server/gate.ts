import type { IncomingMessage } from 'node:http';
import type { Session } from './session.js';

/**
 * THE action gate: every state-changing request (anything but GET/HEAD/OPTIONS) goes through
 * `authorizeAction` before it touches an upstream. One place for the rules, so a new action (runner
 * operation, reel deletion, …) is a route behind this call, never its own ad hoc check:
 *
 *   1. a valid session (401 otherwise);
 *   2. CSRF — SameSite=Lax cookie is the base; on top, a same-origin `Sec-Fetch-Site` (when the
 *      browser sends it), a matching `Origin` (required), and the custom header the app sends
 *      (a cross-site form or no-cors fetch cannot add it without a CORS preflight, which we never grant);
 *   3. for actions that need it, an UNSCOPED session (403 for a managed one) — the brain's own
 *      verdict on the token, not a guess made here.
 *
 * Refusals carry no detail beyond the status, and never echo headers or tokens.
 */
export const ACTION_HEADER = 'x-sb-action';
export const ACTION_HEADER_VALUE = '1';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const isStateChanging = (method: string | undefined): boolean => !SAFE_METHODS.has((method ?? 'GET').toUpperCase());

export type GateResult = { ok: true } | { ok: false; status: 401 | 403; error: string };

export interface GateOptions {
  /** The public origin browsers use (from OAUTH_RESOURCE). */
  origin: string;
  session: Session | undefined;
  /** `unscoped`: the action needs the global grant. `any`: any signed-in session. */
  need: 'unscoped' | 'any';
  /** The brain's verdict on the session; only called when `need` is `unscoped` and CSRF passed. */
  isUnscoped: () => Promise<boolean | undefined>;
}

export async function authorizeAction(req: IncomingMessage, o: GateOptions): Promise<GateResult> {
  if (!o.session) return { ok: false, status: 401, error: 'unauthorized' };
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return { ok: false, status: 403, error: 'cross-site request refused' };
  if (req.headers.origin !== o.origin) return { ok: false, status: 403, error: 'cross-origin request refused' };
  if (req.headers[ACTION_HEADER] !== ACTION_HEADER_VALUE) return { ok: false, status: 403, error: 'missing action header' };
  if (o.need === 'unscoped') {
    const unscoped = await o.isUnscoped();
    if (unscoped === undefined) return { ok: false, status: 401, error: 'unauthorized' }; // session died while asking
    if (!unscoped) return { ok: false, status: 403, error: 'forbidden' };
  }
  return { ok: true };
}
