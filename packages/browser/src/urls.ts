import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { BrowserError } from './driver.js';

// ---------------------------------------------------------------------------
// Which URLs `browser_open` may visit. Only http(s); never the box itself (loopback: core,
// the engines and the browser's own control port all listen there), host-gateway aliases
// (`host.containers.internal`, `*.internal`), or link-local / cloud metadata / special-use
// addresses. In air-gap mode only local-network hosts (aligned with airgap.nft) are allowed (§6.3).
// ---------------------------------------------------------------------------

/** Normalise a host or bracketed IP literal: lowercase, strip brackets, zone IDs, and trailing dots. */
export function normaliseHost(raw: string): string {
  let h = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const zone = h.indexOf('%');
  if (zone >= 0) h = h.slice(0, zone);
  return h.replace(/\.+$/, '');
}

function ipv4Parts(host: string): [number, number, number, number] | null {
  if (isIP(host) !== 4) return null;
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts as [number, number, number, number];
}

/** Expand an IPv6 literal (without zone) to eight 16-bit groups; null when it is not one. */
function ipv6Groups(addr: string): [number, number, number, number, number, number, number, number] | null {
  let a = addr;
  const tail: number[] = [];
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (dotted) {
    const v4 = ipv4Parts(dotted[2]!);
    if (!v4) return null;
    tail.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
    a = dotted[1]!.endsWith('::') ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const parse = (part: string) => (part === '' ? [] : part.split(':'));
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const groups = [...head, ...rest];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const known = groups.length + tail.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return null;
  const zeros = new Array<number>(8 - known).fill(0);
  return [
    ...head.map((g) => Number.parseInt(g, 16)),
    ...(halves.length === 2 ? zeros : []),
    ...rest.map((g) => Number.parseInt(g, 16)),
    ...tail,
  ] as [number, number, number, number, number, number, number, number];
}

export function blockedIp(rawHost: string): boolean {
  const host = normaliseHost(rawHost);
  const v4 = ipv4Parts(host);
  if (v4) {
    const [a, b, c] = v4;
    return (
      a === 0 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (isIP(host) === 6) {
    const g = ipv6Groups(host);
    if (!g) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
    // ::/96 — unspecified, loopback, and IPv4-compatible IPv6
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
    // ::ffff:0:0/96 — IPv4-mapped IPv6
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return true;
    // ::ffff:0:0:0/96 — IPv4-translated IPv6 (RFC 2765)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
    // 64:ff9b::/96 and 64:ff9b:1::/48 — NAT64
    if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)) {
      return true;
    }
    // 2002::/16 — 6to4; 2001::/32 — Teredo; 100::/64 — discard-only
    if (g0 === 0x2002) return true;
    if (g0 === 0x2001 && g1 === 0) return true;
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
    // fe80::/10 — link-local; ff00::/8 — multicast
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return true;
    // fd00:ec2::254 — AWS EC2 IMDSv2 IPv6 metadata
    if (g0 === 0xfd00 && g1 === 0x0ec2 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0x0254) {
      return true;
    }
  }
  return false;
}

/**
 * Local-network hosts allowed in air-gap mode (aligned with deploy/nftables/airgap.nft):
 * RFC 1918 IPv4, IPv6 ULA excluding Tailscale (`fd7a:115c:a1e0::/48`) and metadata, and
 * `.local` / `.lan` / `.home.arpa` / single-label LAN names. Excludes `*.internal` and CGNAT.
 */
export function isLocalNetworkHost(rawHost: string): boolean {
  const host = normaliseHost(rawHost);
  if (!host || blockedIp(host)) return false;
  const v4 = ipv4Parts(host);
  if (v4) {
    const [a, b] = v4;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIP(host) === 6) {
    const g = ipv6Groups(host);
    if (!g) return false;
    // Exclude Tailscale ULA range fd7a:115c:a1e0::/48
    if (g[0] === 0xfd7a && g[1] === 0x115c && g[2] === 0xa1e0) return false;
    return (g[0] & 0xfe00) === 0xfc00;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'host.containers.internal' ||
    host === 'internal' ||
    host.endsWith('.internal')
  ) {
    return false;
  }
  return /\.(local|lan|home\.arpa)$/i.test(host) || !host.includes('.');
}

/** Parse and check a URL for browser_open; adds https:// when the scheme is missing. */
export function checkUrl(raw: string, o: { airgap: boolean }): URL {
  const text = raw.trim();
  if (!text) throw new BrowserError('invalid_url', 'url is empty');
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new BrowserError('invalid_url', `"${raw}" is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BrowserError('invalid_url', `only http and https pages can be opened (not ${url.protocol})`);
  }
  const host = normaliseHost(url.hostname);
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'host.containers.internal' ||
    host === 'internal' ||
    host.endsWith('.internal') ||
    blockedIp(host)
  ) {
    throw new BrowserError('invalid_url', `${host || raw} is not reachable from the browser`);
  }
  if (o.airgap && !isLocalNetworkHost(host)) {
    throw new BrowserError('invalid_url', 'air-gap mode is on: the browser can only open local-network pages');
  }
  return url;
}

/** Resolves a host name to all its addresses (dns.lookup with `all: true`); injectable for tests. */
export type HostLookup = (host: string) => Promise<string[]>;

export const dnsLookup: HostLookup = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * checkUrl, plus the same refusal for host names that resolve to a blocked address
 * (`localtest.me`, `127.0.0.1.nip.io`, a rebinding domain) or fail to resolve (fail-closed).
 * In air-gap mode, every resolved IP must also be on the local network.
 */
export async function checkUrlResolved(
  raw: string,
  o: { airgap: boolean; lookup?: HostLookup; timeoutMs?: number },
): Promise<URL> {
  const url = checkUrl(raw, o);
  const host = normaliseHost(url.hostname);
  if (isIP(host)) return url;
  let addresses: string[];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    addresses = await Promise.race([
      (o.lookup ?? dnsLookup)(host),
      new Promise<string[]>((_, reject) => {
        timer = setTimeout(() => reject(new Error('lookup timed out')), o.timeoutMs ?? 3000);
        timer.unref();
      }),
    ]);
  } catch {
    throw new BrowserError('invalid_url', `${host} could not be resolved`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!addresses.length) {
    throw new BrowserError('invalid_url', `${host} could not be resolved`);
  }
  if (addresses.some((a) => blockedIp(a))) {
    throw new BrowserError('invalid_url', `${host} points at this box, which is not reachable from the browser`);
  }
  if (o.airgap && !addresses.every((a) => isLocalNetworkHost(a))) {
    throw new BrowserError('invalid_url', 'air-gap mode is on: the browser can only open local-network pages');
  }
  return url;
}
