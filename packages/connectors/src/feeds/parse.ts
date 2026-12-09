import { XMLParser } from 'fast-xml-parser';
import { squash, toMs } from '../web/kit.js';

// ---------------------------------------------------------------------------
// Feed parsing for the RSS & Atom feeds connector (H11): RSS 2.0 (and 0.9x), RSS 1.0 (RDF),
// Atom 1.0 and JSON Feed 1.x, plus feed autodiscovery from an HTML page's
// `<link rel="alternate" type="application/rss+xml" href>` tags. Everything that comes out is
// plain text (markup stripped, entities decoded) and links are absolute http(s) URLs only, since
// feed content is untrusted and ends up in prompts and on cards.
// ---------------------------------------------------------------------------

export type FeedFormat = 'rss' | 'rdf' | 'atom' | 'json';

export interface FeedEntry {
  /** Stable identity: guid / id, else the link, else title + date. */
  id: string;
  title: string;
  /** Absolute http(s) link to the article. */
  url?: string;
  /** Plain-text summary (markup stripped). */
  summary?: string;
  /** Unix ms. */
  published?: number;
  author?: string;
}

export interface ParsedFeed {
  format: FeedFormat;
  title: string;
  /** The site the feed belongs to. */
  link?: string;
  description?: string;
  entries: FeedEntry[];
}

/** The document is not a feed (an HTML page, an error page, something else). */
export class NotAFeedError extends Error {
  override name = 'NotAFeedError';
  constructor(
    message: string,
    /** Feed URLs advertised by the page (autodiscovery), when it was HTML. */
    readonly discovered: string[] = [],
  ) {
    super(message);
  }
}

const SUMMARY_MAX = 600;
const ENTRY_MAX = 200;

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
  deg: '°',
  times: '×',
};

const codePoint = (n: number): string => {
  if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return '';
  return String.fromCodePoint(n);
};

/** Decode HTML/XML character references (named common ones and numeric). */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e: string) => {
    if (e[0] === '#') {
      return e[1] === 'x' || e[1] === 'X' ? codePoint(Number.parseInt(e.slice(2), 16)) : codePoint(Number(e.slice(1)));
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

const BLOCK_DROP_TAGS = new Set(['script', 'style', 'noscript', 'iframe']);
const BLOCK_SPACE_TAGS = new Set([
  'p',
  'div',
  'br',
  'li',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'tr',
  'td',
  'figure',
  'figcaption',
]);

const isTagBoundary = (ch: string | undefined): boolean =>
  ch === undefined ||
  ch === '>' ||
  ch === '/' ||
  ch === ' ' ||
  ch === '\t' ||
  ch === '\n' ||
  ch === '\r' ||
  ch === '\f';

/**
 * Linear-time HTML → plain-text stripper: drops comments, `<script>`/`<style>`/`<noscript>`/`<iframe>`
 * blocks, and tags without regex backtracking.
 */
function stripHtmlLinear(s: string): string {
  const lower = s.toLowerCase();
  const out: string[] = [];
  let i = 0;
  const len = s.length;
  while (i < len) {
    const lt = s.indexOf('<', i);
    if (lt === -1) {
      out.push(s.slice(i));
      break;
    }
    if (lt > i) out.push(s.slice(i, lt));
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      if (end === -1) break;
      out.push(' ');
      i = end + 3;
      continue;
    }
    // Extract tag name (after optional leading '/').
    let nameStart = lt + 1;
    const closing = s[nameStart] === '/';
    if (closing) nameStart++;
    let nameEnd = nameStart;
    while (nameEnd < len) {
      const c = lower.charCodeAt(nameEnd);
      if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) nameEnd++;
      else break;
    }
    const tag = lower.slice(nameStart, nameEnd);
    if (!closing && BLOCK_DROP_TAGS.has(tag) && isTagBoundary(s[nameEnd])) {
      const openEnd = s.indexOf('>', nameEnd);
      if (openEnd === -1) break;
      const closeNeedle = `</${tag}`;
      let searchFrom = openEnd + 1;
      let closedAt = -1;
      while (searchFrom < len) {
        const idx = lower.indexOf(closeNeedle, searchFrom);
        if (idx === -1) break;
        const afterName = idx + closeNeedle.length;
        // Require optional whitespace then '>'.
        let p = afterName;
        while (p < len && (s[p] === ' ' || s[p] === '\t' || s[p] === '\n' || s[p] === '\r')) p++;
        if (s[p] === '>') {
          closedAt = p + 1;
          break;
        }
        searchFrom = afterName;
      }
      out.push(' ');
      if (closedAt === -1) break;
      i = closedAt;
      continue;
    }
    const gt = s.indexOf('>', lt + 1);
    if (gt === -1) {
      out.push(s.slice(lt));
      break;
    }
    if (BLOCK_SPACE_TAGS.has(tag) && isTagBoundary(s[nameEnd])) out.push(' ');
    i = gt + 1;
  }
  return out.join('');
}

/** Markup → readable plain text (scripts and styles dropped, block breaks become spaces). */
export function htmlToText(s: string): string {
  if (!s) return '';
  return squash(decodeEntities(stripHtmlLinear(s)));
}

/** An absolute http(s) URL (resolved against `base`), or undefined. */
export function absoluteHttpUrl(raw: unknown, base?: string): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const u = base ? new URL(raw.trim(), base) : new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

const clipText = (t: string, max: number): string => {
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

const MAX_TEXT_DEPTH = 64;

/** Text content of a parsed XML node (string, number or `{#text}`), bounded by recursion depth. */
function text(v: unknown, depth = 0): string {
  if (depth > MAX_TEXT_DEPTH) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    for (const item of v) {
      const s = text(item, depth + 1);
      if (s.trim()) return s;
    }
    return '';
  }
  if (isObj(v) && '#text' in v) return text(v['#text'], depth + 1);
  // Inline XHTML (Atom `type="xhtml"`): the text of every child element, attributes ignored.
  if (isObj(v)) {
    return Object.entries(v)
      .filter(([k]) => !k.startsWith('@_'))
      .flatMap(([, c]) => (Array.isArray(c) ? c : [c]))
      .map((c) => text(c, depth + 1))
      .filter((t) => t.trim())
      .join(' ');
  }
  return '';
}

/** Feed text fields can carry escaped markup (`type="html"`, RSS descriptions): always flatten. */
const plain = (v: unknown): string => htmlToText(text(v));

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  // DOCTYPE/ENTITY declarations are rejected before parsing (FORBIDDEN_XML_DECL), so only the
  // built-in entities (`&lt;`, `&amp;`, …) are ever expanded. Those only shrink the text, and a
  // feed that carries its HTML escaped has hundreds per entry, so their number is not capped.
  processEntities: {
    enabled: true,
    maxEntityCount: 0,
    maxExpandedLength: 65_536,
  },
  htmlEntities: false,
  isArray: (name) => ['item', 'entry', 'link', 'author', 'category', 'contributor'].includes(name),
});

const FORBIDDEN_XML_DECL = /<!(?:doctype|entity)\b/i;

function entryId(parts: { id?: string; url?: string; title: string; published?: number }): string {
  const id = parts.id?.trim();
  if (id) return id;
  if (parts.url) return parts.url;
  return `${parts.title}@${parts.published ?? ''}`;
}

function finishEntry(
  e: { id?: string; title: string; url?: string; summary: string; published?: number; author?: string },
  base: string | undefined,
): FeedEntry | null {
  const url = absoluteHttpUrl(e.url, base);
  const summary = clipText(e.summary, SUMMARY_MAX);
  const title = clipText(e.title || (summary ? clipText(summary, 90) : ''), 300);
  if (!title && !url) return null;
  const out: FeedEntry = {
    id: entryId({
      ...(e.id ? { id: e.id } : {}),
      ...(url ? { url } : {}),
      title,
      ...(e.published !== undefined ? { published: e.published } : {}),
    }),
    title: title || url!,
  };
  if (url) out.url = url;
  if (summary && summary !== title) out.summary = summary;
  if (e.published !== undefined) out.published = e.published;
  if (e.author) out.author = clipText(e.author, 120);
  return out;
}

// --- RSS 2.0 / 0.9x -------------------------------------------------------------------------------

/** `<link>` texts of an RSS element; `atom:link` (same local name) only when it is not rel=self/hub. */
function rssLinks(v: unknown): string[] {
  const out: string[] = [];
  for (const l of list(v)) {
    if (isObj(l)) {
      const rel = typeof l['@_rel'] === 'string' ? l['@_rel'] : undefined;
      if (rel && rel !== 'alternate') continue;
      const t = text(l).trim() || (typeof l['@_href'] === 'string' ? l['@_href'] : '');
      if (t) out.push(t);
    } else {
      const t = text(l).trim();
      if (t) out.push(t);
    }
  }
  return out;
}

function parseRss(rss: Obj, base: string | undefined): ParsedFeed {
  const channel = (isObj(rss.channel) ? rss.channel : {}) as Obj;
  const siteLink = rssLinks(channel.link)
    .map((l) => absoluteHttpUrl(l, base))
    .find(Boolean);
  const entries: FeedEntry[] = [];
  for (const raw of list(channel.item).slice(0, ENTRY_MAX)) {
    if (!isObj(raw)) continue;
    const links = rssLinks(raw.link);
    const guid = raw.guid;
    const guidText = text(guid).trim();
    const guidIsLink = !isObj(guid) || guid['@_isPermaLink'] !== 'false';
    const url = links[0] ?? (guidIsLink && /^https?:\/\//i.test(guidText) ? guidText : undefined);
    const published = toMs(text(raw.pubDate) || text(raw.date) || text(raw.updated));
    const author = plain(raw.creator) || plain(raw.author);
    const e = finishEntry(
      {
        ...(guidText ? { id: guidText } : {}),
        title: plain(raw.title),
        ...(url ? { url } : {}),
        summary: plain(raw.description) || plain(raw.encoded) || plain(raw.summary),
        ...(published !== undefined ? { published } : {}),
        ...(author ? { author } : {}),
      },
      siteLink ?? base,
    );
    if (e) entries.push(e);
  }
  const description = plain(channel.description);
  return {
    format: 'rss',
    title: plain(channel.title) || hostOf(siteLink ?? base) || 'Untitled feed',
    ...(siteLink ? { link: siteLink } : {}),
    ...(description ? { description: clipText(description, 300) } : {}),
    entries,
  };
}

// --- RSS 1.0 (RDF) --------------------------------------------------------------------------------

function parseRdf(rdf: Obj, base: string | undefined): ParsedFeed {
  const channel = (isObj(rdf.channel) ? rdf.channel : {}) as Obj;
  const siteLink = absoluteHttpUrl(text(channel.link), base);
  const entries: FeedEntry[] = [];
  for (const raw of list(rdf.item).slice(0, ENTRY_MAX)) {
    if (!isObj(raw)) continue;
    const url = text(raw.link) || (typeof raw['@_about'] === 'string' ? raw['@_about'] : '');
    const published = toMs(text(raw.date));
    const author = plain(raw.creator);
    const e = finishEntry(
      {
        ...(typeof raw['@_about'] === 'string' ? { id: raw['@_about'] } : {}),
        title: plain(raw.title),
        ...(url ? { url } : {}),
        summary: plain(raw.description) || plain(raw.encoded),
        ...(published !== undefined ? { published } : {}),
        ...(author ? { author } : {}),
      },
      siteLink ?? base,
    );
    if (e) entries.push(e);
  }
  const description = plain(channel.description);
  return {
    format: 'rdf',
    title: plain(channel.title) || hostOf(siteLink ?? base) || 'Untitled feed',
    ...(siteLink ? { link: siteLink } : {}),
    ...(description ? { description: clipText(description, 300) } : {}),
    entries,
  };
}

// --- Atom 1.0 -------------------------------------------------------------------------------------

function atomLink(links: unknown, base: string | undefined): string | undefined {
  const all = list(links).filter(isObj);
  const pick =
    all.find((l) => l['@_rel'] === 'alternate' && (!l['@_type'] || /html/i.test(String(l['@_type'])))) ??
    all.find((l) => l['@_rel'] === undefined || l['@_rel'] === 'alternate');
  return absoluteHttpUrl(pick?.['@_href'], base);
}

function parseAtom(feed: Obj, base: string | undefined): ParsedFeed {
  const siteLink = atomLink(feed.link, base);
  const feedAuthor = list(feed.author)
    .map((a) => (isObj(a) ? plain(a.name) : plain(a)))
    .find(Boolean);
  const entries: FeedEntry[] = [];
  for (const raw of list(feed.entry).slice(0, ENTRY_MAX)) {
    if (!isObj(raw)) continue;
    const url = atomLink(raw.link, siteLink ?? base);
    const published = toMs(text(raw.published) || text(raw.updated) || text(raw.issued) || text(raw.modified));
    const author =
      list(raw.author)
        .map((a) => (isObj(a) ? plain(a.name) : plain(a)))
        .find(Boolean) ?? feedAuthor;
    const e = finishEntry(
      {
        id: text(raw.id),
        title: plain(raw.title),
        ...(url ? { url } : {}),
        summary: plain(raw.summary) || plain(raw.content),
        ...(published !== undefined ? { published } : {}),
        ...(author ? { author } : {}),
      },
      siteLink ?? base,
    );
    if (e) entries.push(e);
  }
  const description = plain(feed.subtitle);
  return {
    format: 'atom',
    title: plain(feed.title) || hostOf(siteLink ?? base) || 'Untitled feed',
    ...(siteLink ? { link: siteLink } : {}),
    ...(description ? { description: clipText(description, 300) } : {}),
    entries,
  };
}

// --- JSON Feed 1.x --------------------------------------------------------------------------------

function parseJsonFeed(doc: Obj, base: string | undefined): ParsedFeed {
  const siteLink = absoluteHttpUrl(doc.home_page_url, base);
  const entries: FeedEntry[] = [];
  for (const raw of list(doc.items).slice(0, ENTRY_MAX)) {
    if (!isObj(raw)) continue;
    const url = typeof raw.url === 'string' ? raw.url : typeof raw.external_url === 'string' ? raw.external_url : '';
    const published = toMs(
      typeof raw.date_published === 'string'
        ? raw.date_published
        : typeof raw.date_modified === 'string'
          ? raw.date_modified
          : undefined,
    );
    const authors = [...list(raw.authors), ...list(raw.author)];
    const author = authors.map((a) => (isObj(a) && typeof a.name === 'string' ? squash(a.name) : '')).find(Boolean);
    const summary =
      (typeof raw.summary === 'string' ? htmlToText(raw.summary) : '') ||
      (typeof raw.content_text === 'string' ? squash(raw.content_text) : '') ||
      (typeof raw.content_html === 'string' ? htmlToText(raw.content_html) : '');
    const id = typeof raw.id === 'string' || typeof raw.id === 'number' ? String(raw.id) : undefined;
    const e = finishEntry(
      {
        ...(id ? { id } : {}),
        title: typeof raw.title === 'string' ? htmlToText(raw.title) : '',
        ...(url ? { url } : {}),
        summary,
        ...(published !== undefined ? { published } : {}),
        ...(author ? { author } : {}),
      },
      siteLink ?? base,
    );
    if (e) entries.push(e);
  }
  const description = typeof doc.description === 'string' ? htmlToText(doc.description) : '';
  return {
    format: 'json',
    title: (typeof doc.title === 'string' && htmlToText(doc.title)) || hostOf(siteLink ?? base) || 'Untitled feed',
    ...(siteLink ? { link: siteLink } : {}),
    ...(description ? { description: clipText(description, 300) } : {}),
    entries,
  };
}

function hostOf(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

const looksLikeHtml = (s: string) =>
  /^\s*(<!doctype html|<html[\s>])/i.test(s) || /<(head|body)[\s>]/i.test(s.slice(0, 4096));

/**
 * Parse a feed document. `url` (the feed's own URL) resolves relative links. Throws NotAFeedError
 * for anything that is not a feed (with the feed links an HTML page advertises).
 */
export function parseFeed(body: string, url?: string): ParsedFeed {
  const src = body.replace(/^﻿/, '').trim();
  if (!src) throw new NotAFeedError('the feed is empty');
  if (src.startsWith('{')) {
    let doc: unknown;
    try {
      doc = JSON.parse(src);
    } catch {
      throw new NotAFeedError('the response is malformed JSON, not a feed');
    }
    if (
      isObj(doc) &&
      typeof doc.version === 'string' &&
      doc.version.includes('jsonfeed.org') &&
      Array.isArray(doc.items)
    ) {
      return parseJsonFeed(doc, url);
    }
    throw new NotAFeedError('the response is JSON but not a JSON Feed');
  }
  if (looksLikeHtml(src)) {
    throw new NotAFeedError('this is a web page, not a feed', url ? discoverFeeds(src, url) : []);
  }
  if (FORBIDDEN_XML_DECL.test(src)) {
    throw new NotAFeedError('XML DOCTYPE and ENTITY declarations are not allowed in feeds');
  }
  let doc: Obj;
  try {
    doc = xml.parse(src) as Obj;
  } catch (err) {
    throw new NotAFeedError(`the feed is malformed XML: ${(err as Error).message}`);
  }
  if (isObj(doc.rss)) return parseRss(doc.rss, url);
  if (isObj(doc.RDF)) return parseRdf(doc.RDF, url);
  if (isObj(doc.feed)) return parseAtom(doc.feed, url);
  // RSS 0.9x documents sometimes lack the <rss> wrapper.
  if (isObj(doc.channel)) return parseRss({ channel: doc.channel }, url);
  throw new NotAFeedError('the document is not RSS, Atom or JSON Feed');
}

const FEED_TYPES = /^application\/(rss\+xml|atom\+xml|rdf\+xml|feed\+json|json)$/i;

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  // The lookbehind makes a name start only where a name can start; without it a long run of name
  // characters with no `=` is rescanned from every position in the run.
  for (const m of tag.matchAll(/(?<![-a-z0-9_:.])([a-z_:][-a-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    out[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** Feed URLs an HTML page advertises with `<link rel="alternate" type="application/rss+xml">`. */
export function discoverFeeds(html: string, pageUrl: string): string[] {
  // Nothing after the last `>` is a complete tag; leaving it out keeps the scan linear on `<link<link…`.
  const start = html.slice(0, 256 * 1024);
  const head = start.slice(0, start.lastIndexOf('>') + 1);
  const found: string[] = [];
  for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const rel = (a.rel ?? '').toLowerCase().split(/\s+/);
    if (!rel.includes('alternate') || !FEED_TYPES.test((a.type ?? '').trim())) continue;
    if (a.type?.toLowerCase() === 'application/json' && !/feed/i.test(`${a.title ?? ''} ${a.href ?? ''}`)) continue;
    const href = absoluteHttpUrl(a.href, pageUrl);
    if (href && !found.includes(href)) found.push(href);
  }
  return found;
}
