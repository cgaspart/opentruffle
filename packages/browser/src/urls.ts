import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { BrowserError } from './driver.js';

// ---------------------------------------------------------------------------
// Which URLs `browser_open` may visit. Only http(s); never the box itself (loopback: core,
// the engines and the browser's own control port all listen there) or link-local / cloud
// metadata addresses. In air-gap mode only local-network hosts are allowed (§6.3).
// ---------------------------------------------------------------------------

const ipv4 = (host: string): number[] | null => {
  if (isIP(host) !== 4) return null;
  return host.split('.').map(Number);
};

function blockedIp(host: string): boolean {
  const v4 = ipv4(host);
  if (v4) {
    const [a, b] = v4 as [number, number];
    return a === 127 || a === 0 || (a === 169 && b === 254);
  }
  if (isIP(host) === 6) {
    const h = host.toLowerCase();
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab]/.test(h)) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped) return blockedIp(mapped[1]!);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
    if (hex) {
      const hi = Number.parseInt(hex[1]!, 16);
      const lo = Number.parseInt(hex[2]!, 16);
      return blockedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
  }
  return false;
}

export function isLocalNetworkHost(host: string): boolean {
  const v4 = ipv4(host);
  if (v4) {
    const [a, b] = v4 as [number, number];
    return (
      a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (isIP(host) === 6) return /^f[cd]/i.test(host);
  return /\.(local|lan|home\.arpa|internal)$/i.test(host) || !host.includes('.');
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
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || blockedIp(host) || host === 'metadata.google.internal') {
    throw new BrowserError('invalid_url', `${host} is not reachable from the browser`);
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
 * (`localtest.me`, `127.0.0.1.nip.io`, a rebinding domain): the browser would otherwise reach the
 * box's own loopback services. A name that does not resolve is left to the browser to report.
 */
export async function checkUrlResolved(
  raw: string,
  o: { airgap: boolean; lookup?: HostLookup; timeoutMs?: number },
): Promise<URL> {
  const url = checkUrl(raw, o);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) return url;
  let addresses: string[];
  try {
    addresses = await Promise.race([
      (o.lookup ?? dnsLookup)(host),
      new Promise<string[]>((_, reject) =>
        setTimeout(() => reject(new Error('lookup timed out')), o.timeoutMs ?? 3000).unref(),
      ),
    ]);
  } catch {
    return url;
  }
  if (addresses.some((a) => blockedIp(a.toLowerCase()))) {
    throw new BrowserError('invalid_url', `${host} points at this box, which is not reachable from the browser`);
  }
  return url;
}
