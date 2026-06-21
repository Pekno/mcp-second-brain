import ipaddr from 'ipaddr.js';
import type { IncomingMessage } from 'node:http';

/**
 * IP allowlist for the read-only `/ui` dashboard (UI_ALLOW_CIDR). Lets the dashboard be reached
 * without a bearer token from trusted networks (e.g. your LAN), so the static MCP token isn't
 * needed just to view it. The `/mcp` endpoint is unaffected — it always requires token/OAuth.
 *
 * Behind a reverse proxy the TCP peer is the proxy, not the client, so the real client IP lives
 * in X-Forwarded-For. We trust XFF ONLY when TRUST_PROXY is set, and then take the RIGHTMOST hop
 * — the entry the immediately-upstream proxy appended (the real peer it saw). The leftmost
 * entries are client-supplied and spoofable.
 * ponytail: trusts exactly one proxy hop; for multiple proxies, gate at the edge instead.
 */
type Addr = ReturnType<typeof ipaddr.process>;
type Cidr = ReturnType<typeof ipaddr.parseCIDR>;

interface IpRequest {
  headers: IncomingMessage['headers'];
  socket: { remoteAddress?: string | undefined };
}

export interface UiGate {
  /** True iff the request's client IP falls inside the configured allowlist. Fail-closed. */
  allows(req: IpRequest): boolean;
}

function clientIp(req: IpRequest, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff.join(',') : xff;
    if (raw) {
      const hops = raw.split(',').map((s) => s.trim()).filter(Boolean);
      const last = hops[hops.length - 1];
      if (last) return last;
    }
  }
  return req.socket.remoteAddress ?? '';
}

function inRanges(addr: Addr, ranges: Cidr[]): boolean {
  return ranges.some(([net, bits]) => {
    if (addr.kind() !== net.kind()) return false; // match() only compares same-family addresses
    return (addr as { match(o: Addr, b: number): boolean }).match(net, bits);
  });
}

export function createUiGate(cidrList: string, trustProxy: boolean): UiGate {
  const ranges = cidrList
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((c) => ipaddr.parseCIDR(c)); // throws on a malformed CIDR → fail fast at startup

  return {
    allows(req: IpRequest): boolean {
      try {
        // ipaddr.process collapses IPv4-mapped IPv6 (::ffff:192.168.1.5) back to IPv4.
        return inRanges(ipaddr.process(clientIp(req, trustProxy)), ranges);
      } catch {
        return false;
      }
    },
  };
}
