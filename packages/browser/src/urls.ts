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
