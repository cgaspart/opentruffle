import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { LinkPreview } from '@opentruffle/shared';
import { extractPage } from './html.js';
import { ensureOk, HttpError, readLimited, request } from './http.js';
import { ToolFailure } from './kit.js';

// ---------------------------------------------------------------------------
// web_fetch (§1.5 A18, §4.2): fetch a public URL and return its readable text plus OpenGraph
// metadata (used for link unfurls, C6). Pages are fetched by core, so addresses that reach the
// box itself (loopback engines with no auth, §2.2), link-local metadata services and — unless
// allowed — the private LAN are refused, on every redirect hop.
// ---------------------------------------------------------------------------

export const FETCH_DEFAULT_MAX_CHARS = 12_000;
export const FETCH_MAX_CHARS = 100_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const FETCH_UA = 'Mozilla/5.0 (compatible; opentruffle/1.0; +https://github.com/opentruffle/opentruffle)';

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

export interface WebFetchOptions {
  fetch: typeof fetch;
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
  const p = ip.split('.').map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}

/** Classify an IP literal: 'local' (this box, link-local, unspecified), 'private' (LAN), or 'public'. */
export function classifyIp(ip: string): 'local' | 'private' | 'public' {
  let addr = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  const mapped = /^(?:0:0:0:0:0:ffff:|::ffff:)(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (mapped) addr = mapped[1]!;
  const v4 = ipv4Parts(addr);
  if (v4) {
    const [a, b] = v4 as [number, number, number, number];
    if (a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224) return 'local';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127))
      return 'private';
    return 'public';
  }
  if (addr === '::' || addr === '::1' || /^fe[89ab]/.test(addr) || /^ff/.test(addr)) return 'local';
  // Hex-form IPv4-mapped (::ffff:7f00:1) and NAT64-style embeddings of local IPv4 addresses.
  const hexMapped = /^(?:0:0:0:0:0:ffff:|::ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(addr);
  if (hexMapped) {
    const hi = Number.parseInt(hexMapped[1]!, 16);
    const lo = Number.parseInt(hexMapped[2]!, 16);
    return classifyIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (/^f[cd]/.test(addr)) return 'private';
  return 'public';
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
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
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
    if (kind === 'local' || (kind === 'private' && !o.allowPrivateNetworks)) {
      throw new ToolFailure(`${host} resolves to a ${kind} address (${a}); web_fetch only reaches the public web`);
    }
  }
  return u;
}

const TEXTUAL =
  /^(text\/|application\/(json|ld\+json|xml|rss\+xml|atom\+xml|xhtml\+xml|javascript|x-ndjson)|image\/svg)/i;

/** Fetch `url` (following up to five checked redirects) and extract its readable text. */
export async function webFetch(url: string, o: WebFetchOptions): Promise<WebPage> {
  const maxChars = Math.min(Math.max(o.maxChars ?? FETCH_DEFAULT_MAX_CHARS, 200), FETCH_MAX_CHARS);
  let current = (await assertFetchable(url, o)).toString();
  let res: Response | undefined;
  for (let hop = 0; ; hop++) {
    res = await request(o.fetch, current, {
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
