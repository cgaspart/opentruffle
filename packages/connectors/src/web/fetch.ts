import type { LookupOptions } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import type { LinkPreview } from '@opentruffle/shared';
import { Agent, fetch as undiciFetch } from 'undici';
import { extractPage } from './html.js';
import { ensureOk, HttpError, readLimited, request } from './http.js';
import { ToolFailure } from './kit.js';

// ---------------------------------------------------------------------------
// web_fetch (§1.5 A18, §4.2): fetch a public URL and return its readable text plus OpenGraph
// metadata (used for link unfurls, C6). Pages are fetched by core, so addresses that reach the
// box itself (loopback engines with no auth, §2.2), link-local metadata services and — unless
// allowed — the private LAN are refused, on every redirect hop: once before the request (clear
// errors, IP literals) and again when the socket connects (the dispatcher's lookup), so a DNS
// answer that changes between the two (rebinding) cannot reach them.
// ---------------------------------------------------------------------------

export const FETCH_DEFAULT_MAX_CHARS = 12_000;
export const FETCH_MAX_CHARS = 100_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const FETCH_UA = 'Mozilla/5.0 (compatible; opentruffle/1.0; +https://github.com/opentruffle/opentruffle)';

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

export interface WebFetchOptions {
  /**
   * Fetch implementation (default: undici's). It must honour the undici `dispatcher` request
   * option, which carries the connect-time address check; tests inject fakes that ignore it.
   */
  fetch?: typeof fetch;
  /** DNS resolution used for the address check (default: node:dns lookup, all addresses). */
  lookup?: Lookup;
  /** Allow RFC 1918 / ULA / CGNAT addresses (loopback and link-local stay blocked). */
  allowPrivateNetworks?: boolean;
  maxChars?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WebPage {
  url: string;
  final_url: string;
  status: number;
  content_type: string;
  title: string;
  description?: string;
  site_name?: string;
  image_url?: string;
  byline?: string;
  /** Unix ms. */
  published?: number;
  lang?: string;
  /** Readable text (clipped to max_chars). */
  text: string;
  /** Length of the full readable text. */
  length: number;
  truncated: boolean;
  /** Readability found an article (false: flattened page or non-HTML text). */
  article: boolean;
  link_preview: LinkPreview;
}

const defaultLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true });

function ipv4Parts(ip: string): number[] | null {
  const p = ip.split('.');
  if (p.length !== 4 || !p.every((x) => /^\d{1,3}$/.test(x))) return null;
  const n = p.map(Number);
  return n.every((x) => x <= 255) ? n : null;
}

/** Expand an IPv6 literal (without zone) to eight 16-bit groups; null when it is not one. */
function ipv6Groups(addr: string): number[] | null {
  let a = addr;
  const tail: number[] = [];
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (dotted) {
    const v4 = ipv4Parts(dotted[2]!);
    if (!v4) return null;
    tail.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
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
  ];
}

const v4From = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/** Classify an IP literal: 'local' (this box, link-local, unspecified), 'private' (LAN), or 'public'. */
export function classifyIp(ip: string): 'local' | 'private' | 'public' {
  let addr = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  const v4 = ipv4Parts(addr);
  if (v4) {
    const [a, b, c] = v4 as [number, number, number, number];
    // Unspecified, loopback, link-local, IETF protocol assignments (192.0.0.0/24), benchmarking (198.18.0.0/15), multicast/reserved.
    if (
      a === 0 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    ) {
      return 'local';
    }
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127))
      return 'private';
    return 'public';
  }
  const g = ipv6Groups(addr);
  // Not an address we understand: never treat it as public.
  if (!g) return 'local';
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const zeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  // ::/96 — unspecified, loopback and IPv4-compatible (::a.b.c.d); ::ffff:0:0/96 — IPv4-mapped.
  if (zeroTo(6)) return classifyIp(v4From(g6, g7));
  if (zeroTo(5) && g5 === 0xffff) return classifyIp(v4From(g6, g7));
  // ::ffff:0:0:0/96 — IPv4-translated (RFC 2765) (MD-7).
  if (zeroTo(4) && g4 === 0xffff && g5 === 0) return classifyIp(v4From(g6, g7));
  // 100::/64 — Discard-Only prefix (RFC 6666) (MD-7).
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return 'local';
  // AWS IPv6 EC2 Instance Metadata endpoint fd00:ec2::254 (HI-5).
  if (g0 === 0xfd00 && g1 === 0x0ec2 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0x0254) {
    return 'local';
  }
  // NAT64: well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48 embed the IPv4 address last.
  if (g0 === 0x64 && g1 === 0xff9b) {
    const inner = classifyIp(v4From(g6, g7));
    return g2 === 1 && inner === 'public' ? 'private' : inner;
  }
  // 6to4 (2002::/16) embeds the IPv4 address in groups 1–2; Teredo (2001::/32) the client's, inverted.
  if (g0 === 0x2002) return classifyIp(v4From(g1, g2));
  if (g0 === 0x2001 && g1 === 0) return classifyIp(v4From(g6 ^ 0xffff, g7 ^ 0xffff));
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return 'local';
  // Unique local (fc00::/7) and deprecated site-local (fec0::/10).
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfec0) return 'private';
  return 'public';
}

/** True when `ip` lies in CGNAT / Tailscale range (100.64.0.0/10). */
export function isCgnatIp(ip: string): boolean {
  let addr = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  const v4 = ipv4Parts(addr);
  if (v4) return v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127;
  const g = ipv6Groups(addr);
  if (!g) return false;
  const zeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeroTo(5) && g[5] === 0xffff) return isCgnatIp(v4From(g[6]!, g[7]!));
  if (zeroTo(4) && g[4] === 0xffff && g[5] === 0) return isCgnatIp(v4From(g[6]!, g[7]!));
  return false;
}

/**
 * Reject loopback, link-local/metadata, and container-gateway hostnames/IPs for LAN-capable
 * connectors (Home Assistant, CalDAV, IMAP), while allowing RFC 1918 LAN private IPs (HI-5).
 */
export function assertNotLoopbackOrMetadataHost(rawHost: string, label = 'host'): void {
  const host = rawHost
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!host) throw new ToolFailure(`${label} cannot be empty`);
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'host.containers.internal' ||
    host === 'host.docker.internal' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal')
  ) {
    throw new ToolFailure(`${label} "${rawHost}" points to a loopback or internal host, which is not allowed`);
  }
  if (isIP(host) && classifyIp(host) === 'local') {
    throw new ToolFailure(`${label} "${rawHost}" points to a loopback or link-local address, which is not allowed`);
  }
}

const isRefused = (kind: ReturnType<typeof classifyIp>, allowPrivate: boolean | undefined) =>
  kind === 'local' || (kind === 'private' && !allowPrivate);

const refusal = (host: string, kind: string, address: string) =>
  `${host} resolves to a ${kind} address (${address}); web_fetch only reaches the public web`;

/**
 * A `net` lookup that resolves through `o.lookup` and refuses local (and, unless allowed,
 * private) addresses. Installed as the connection-time lookup of web_fetch's dispatcher, so the
 * address the socket actually connects to is the one that was checked: a host that answers the
 * pre-flight check with a public address and the connection with 127.0.0.1 (DNS rebinding) is
 * refused when it connects.
 */
export function guardedLookup(o: Pick<WebFetchOptions, 'lookup' | 'allowPrivateNetworks'>): LookupFunction {
  const resolve = o.lookup ?? defaultLookup;
  return ((hostname: string, options: LookupOptions, callback: (...args: unknown[]) => void) => {
    resolve(hostname).then(
      (all) => {
        const family = options?.family === 4 || options?.family === 6 ? options.family : 0;
        const addrs = family ? all.filter((a) => a.family === family) : all;
        if (!addrs.length) {
          const err = Object.assign(new Error(`cannot resolve ${hostname}`), { code: 'ENOTFOUND', hostname });
          callback(err);
          return;
        }
        for (const a of addrs) {
          const kind = classifyIp(a.address);
          if (isRefused(kind, o.allowPrivateNetworks)) {
            callback(new Error(refusal(hostname, kind, a.address)));
            return;
          }
        }
        if (options?.all)
          callback(
            null,
            addrs.map((a) => ({ address: a.address, family: a.family })),
          );
        else callback(null, addrs[0]!.address, addrs[0]!.family);
      },
      (err: unknown) => callback(err),
    );
  }) as LookupFunction;
}

const agents = new WeakMap<Lookup, Map<boolean, Agent>>();

/** The dispatcher web_fetch connects through (one per lookup and private-network setting). */
export function guardedDispatcher(o: Pick<WebFetchOptions, 'lookup' | 'allowPrivateNetworks'>): Agent {
  const key = o.lookup ?? defaultLookup;
  let byPrivate = agents.get(key);
  if (!byPrivate) {
    byPrivate = new Map();
    agents.set(key, byPrivate);
  }
  const allow = o.allowPrivateNetworks === true;
  let agent = byPrivate.get(allow);
  if (!agent) {
    agent = new Agent({ connect: { lookup: guardedLookup({ lookup: key, allowPrivateNetworks: allow }) } });
    byPrivate.set(allow, agent);
  }
  return agent;
}

/** Refuse URLs that are not http(s) or that resolve to addresses core must not fetch for the model. */
export async function assertFetchable(raw: string, o: Pick<WebFetchOptions, 'lookup' | 'allowPrivateNetworks'>) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ToolFailure(`"${raw}" is not a valid URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    throw new ToolFailure('only http and https URLs can be fetched');
  const host = u.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    throw new ToolFailure(`${host} is a local address; web_fetch only reaches the public web`);
  }
  let addrs: string[];
  if (isIP(host)) addrs = [host];
  else {
    try {
      addrs = (await (o.lookup ?? defaultLookup)(host)).map((a) => a.address);
    } catch (err) {
      throw new ToolFailure(`cannot resolve ${host}: ${(err as { code?: string }).code ?? (err as Error).message}`);
    }
    if (!addrs.length) throw new ToolFailure(`cannot resolve ${host}`);
  }
  for (const a of addrs) {
    const kind = classifyIp(a);
    if (isRefused(kind, o.allowPrivateNetworks)) throw new ToolFailure(refusal(host, kind, a));
  }
  return u;
}

const TEXTUAL =
  /^(text\/|application\/(json|ld\+json|xml|rss\+xml|atom\+xml|xhtml\+xml|javascript|x-ndjson)|image\/svg)/i;

/** Fetch `url` (following up to five checked redirects) and extract its readable text. */
export async function webFetch(url: string, o: WebFetchOptions): Promise<WebPage> {
  const maxChars = Math.min(Math.max(o.maxChars ?? FETCH_DEFAULT_MAX_CHARS, 200), FETCH_MAX_CHARS);
  let current = (await assertFetchable(url, o)).toString();
  const fetchFn = o.fetch ?? (undiciFetch as unknown as typeof fetch);
  const dispatcher = guardedDispatcher(o);
  let res: Response | undefined;
  for (let hop = 0; ; hop++) {
    res = await request(fetchFn, current, {
      dispatcher,
      headers: {
        'user-agent': FETCH_UA,
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5',
        'accept-language': 'en;q=0.9,*;q=0.5',
      },
      redirect: 'manual',
      timeoutMs: o.timeoutMs ?? 20_000,
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (res.status < 300 || res.status >= 400 || res.status === 304) break;
    const loc = res.headers.get('location');
    await res.body?.cancel().catch(() => undefined);
    if (!loc) throw new HttpError(res.status, `${new URL(current).host} redirected without a location`);
    if (hop >= MAX_REDIRECTS) throw new ToolFailure(`too many redirects fetching ${url}`);
    current = (await assertFetchable(new URL(loc, current).toString(), o)).toString();
  }
  await ensureOk(res, new URL(current).host);
  const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const isHtml = contentType === 'text/html' || contentType === 'application/xhtml+xml' || contentType === '';
  if (!isHtml && !TEXTUAL.test(contentType)) {
    await res.body?.cancel().catch(() => undefined);
    const len = res.headers.get('content-length');
    throw new ToolFailure(
      `${current} is ${contentType}${len ? ` (${len} bytes)` : ''}, not a web page; web_fetch reads HTML and text only`,
    );
  }
  const body = await readLimited(res, MAX_BYTES);
  const page: WebPage = {
    url,
    final_url: current,
    status: res.status,
    content_type: contentType || 'text/html',
    title: current,
    text: '',
    length: 0,
    truncated: false,
    article: false,
    link_preview: { url: current },
  };
  let full: string;
  if (isHtml && (contentType !== '' || /<(html|body|head|p|div)[\s>]/i.test(body.text.slice(0, 4096)))) {
    const ex = extractPage(body.text, current);
    full = ex.text;
    page.title = ex.title;
    page.article = ex.article;
    const m = ex.meta;
    if (m.description) page.description = m.description;
    if (m.siteName) page.site_name = m.siteName;
    if (m.image) page.image_url = m.image;
    if (ex.byline) page.byline = ex.byline;
    if (m.published !== undefined) page.published = m.published;
    if (m.lang) page.lang = m.lang;
    page.link_preview = {
      url: m.canonical ?? current,
      title: ex.title,
      ...(m.description ? { description: m.description } : {}),
      ...(m.image ? { image_url: m.image } : {}),
      ...(m.siteName ? { site_name: m.siteName } : {}),
    };
  } else {
    full = body.text.replace(/\r\n/g, '\n').trim();
    page.title = new URL(current).pathname.split('/').filter(Boolean).at(-1) ?? current;
    page.link_preview = { url: current, title: page.title };
  }
  page.length = full.length;
  page.truncated = body.truncated || full.length > maxChars;
  page.text = full.length > maxChars ? full.slice(0, maxChars) : full;
  return page;
}

/** The model-facing rendering of a fetched page. */
export function formatPage(p: WebPage, maxChars: number): string {
  const head: string[] = [`Title: ${p.title}`, `URL: ${p.final_url}`];
  const facts = [
    p.site_name ? `Site: ${p.site_name}` : '',
    p.byline ? `By: ${p.byline}` : '',
    p.published !== undefined ? `Published: ${new Date(p.published).toISOString().slice(0, 10)}` : '',
  ].filter(Boolean);
  if (facts.length) head.push(facts.join(' | '));
  if (p.description) head.push(`Description: ${p.description}`);
  let out = `${head.join('\n')}\n\n${p.text || '(no readable text on this page)'}`;
  if (p.truncated) {
    out += `\n\n[truncated: showing ${p.text.length} of ${p.length} characters${
      maxChars < FETCH_MAX_CHARS ? '; call web_fetch again with a larger max_chars for more' : ''
    }]`;
  }
  return out;
}
