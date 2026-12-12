import {
  type JsonObject,
  type LinkPreview,
  type Logger,
  type Node,
  type SettingsRepo,
  THREAD_IDS,
  type ToolResult,
} from '@opentruffle/shared';
import type { NodeStore } from './nodes.js';
import type { Registry } from './tools/registry.js';
import { errorMessage, truncate } from './util.js';

/** Previews per message (the first URLs in reading order). */
export const MAX_PREVIEWS_PER_MESSAGE = 3;
/** Per-URL fetch budget; an unfurl never delays anything else. */
export const UNFURL_TIMEOUT_MS = 10_000;
/** Max URL length considered for previews or image_url. */
export const MAX_URL_LENGTH = 2048;
/** Max concurrent outbound web_fetch calls from LinkUnfurler. */
export const MAX_CONCURRENT_FETCHES = 4;
const MAX_QUEUED_UNFURLS = 32;
const CACHE_SIZE = 256;

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out as [number, number, number, number];
}

function isPrivateIpv4([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a === 169 && b === 254) return true; // link-local & cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv6Groups(rawIp: string): number[] | null {
  if (rawIp.includes('%')) return null;
  const halves = rawIp.split('::');
  if (halves.length > 2) return null;
  const parsePart = (s: string): number[] | null => {
    if (!s) return [];
    const out: number[] = [];
    for (const seg of s.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]!);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv6(rawIp: string): boolean {
  const g = parseIpv6Groups(rawIp);
  if (!g) return true;
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    (g[7] === 0 || g[7] === 1)
  ) {
    return true;
  }
  // IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) {
    return isPrivateIpv4([(g[6]! >> 8) & 0xff, g[6]! & 0xff, (g[7]! >> 8) & 0xff, g[7]! & 0xff]);
  }
  // NAT64 (64:ff9b::/96)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateIpv4([(g[6]! >> 8) & 0xff, g[6]! & 0xff, (g[7]! >> 8) & 0xff, g[7]! & 0xff]);
  }
  const first = g[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // site-local fec0::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
  return false;
}

/**
 * Validate that a URL is safe to fetch or display externally: http(s) only, no embedded userinfo,
 * bounded length, and no loopback/private/link-local/ULA/localhost/*.local/single-label host.
 */
export function safeExternalUrl(raw: string, base?: string): URL | null {
  if (!raw || raw.length > MAX_URL_LENGTH) return null;
  let u: URL;
  try {
    u = base !== undefined ? new URL(raw, base) : new URL(raw);
  } catch {
    return null;
  }
  if (u.href.length > MAX_URL_LENGTH) return null;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const rawHost = u.hostname.toLowerCase();
  if (!rawHost) return null;
  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    return isPrivateIpv6(rawHost.slice(1, -1)) ? null : u;
  }
  const host = rawHost.replace(/\.+$/, '');
  if (!host) return null;
  const ipv4 = parseIpv4(host);
  if (ipv4) return isPrivateIpv4(ipv4) ? null : u;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa') ||
    !host.includes('.')
  ) {
    return null;
  }
  return u;
}

/** Safe external http(s) URLs of a message in order, deduplicated, without trailing punctuation. */
export function extractUrls(text: string, max = MAX_PREVIEWS_PER_MESSAGE): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    // Trailing punctuation of the sentence, and an unbalanced closing bracket (markdown links).
    for (;;) {
      const last = url.at(-1);
      if (!last) break;
      if ('.,;:!?\'"*_'.includes(last)) url = url.slice(0, -1);
      else if (last === ')' && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0))
        url = url.slice(0, -1);
      else if (last === ']' || last === '>') url = url.slice(0, -1);
      else break;
    }
    if (!safeExternalUrl(url)) continue;
    if (!out.includes(url)) out.push(url);
    if (out.length >= max) break;
  }
  return out;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function pick(o: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!o) return undefined;
  for (const k of keys) {
    const v = str(o[k]);
    if (v) return v;
  }
  return undefined;
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function safeImageUrl(url: string | undefined, base: string): string | undefined {
  if (!url) return undefined;
  const parsed = safeExternalUrl(url, base);
  return parsed ? parsed.toString() : undefined;
}

/**
 * A LinkPreview from a `web_fetch` result. The result's shape is the connector's (§4.2 lists only
 * the tool's arguments), so OpenGraph fields are read from `data` (flat, or under `og`/`meta`/
 * `metadata`, with `og:`-prefixed or plain keys), falling back to the Readability text: a
 * `Title:` line or the first heading, and the first paragraph. Null when nothing usable came back.
 */
export function previewFromFetch(url: string, res: ToolResult): LinkPreview | null {
  if (res.isError) return null;
  const parsedUrl = safeExternalUrl(url);
  if (!parsedUrl) return null;
  const data = obj(res.data);
  const nested = [data, obj(data?.og), obj(data?.opengraph), obj(data?.meta), obj(data?.metadata)].filter(
    (x): x is Record<string, unknown> => x !== undefined,
  );
  const field = (keys: string[]) => {
    for (const o of nested) {
      const v = pick(o, keys);
      if (v) return v;
    }
    return undefined;
  };
  let title = field(['og:title', 'og_title', 'title', 'twitter:title']);
  let description = field(['og:description', 'og_description', 'description', 'twitter:description', 'excerpt']);
  const image = field(['og:image', 'og_image', 'image_url', 'image', 'twitter:image']);
  const site = field(['og:site_name', 'og_site_name', 'site_name', 'siteName', 'site']);
  const text = res.content.trim();
  if (!title && text) {
    const titleLine = /^\s*title:\s*(.+)$/im.exec(text)?.[1] ?? /^\s*#{1,3}\s+(.+)$/m.exec(text)?.[1];
    title = str(titleLine);
  }
  if (!description && text) {
    const para = text
      .split(/\n\s*\n/)
      .map((p) => p.replace(/\s+/g, ' ').trim())
      .find((p) => p.length > 40 && !/^(title|url|source):/i.test(p) && !p.startsWith('#'));
    description = str(para);
  }
  if (!title && !description) return null;
  const preview: LinkPreview = { url };
  if (title) preview.title = truncate(title, 200, '…');
  if (description) preview.description = truncate(description, 300, '…');
  const img = safeImageUrl(image, url);
  if (img) preview.image_url = img;
  if (site) preview.site_name = truncate(site, 80, '…');
  else preview.site_name = parsedUrl.hostname.replace(/^www\./, '');
  return preview;
}

export interface LinkUnfurlerDeps {
  nodes: NodeStore;
  registry: Registry;
  settings: SettingsRepo;
  log: Logger;
}

/**
 * Link unfurling (C6 rich link card, C14 link previews): URLs authored by the user are fetched
 * through the registered `web_fetch` tool (connectors/web; disabled in air-gap mode) and the
 * OpenGraph metadata lands in the node's `data.link_previews` (a `node.updated` event).
 * Assistant messages never trigger fetches for assistant-introduced URLs (only URLs explicitly
 * present in prior user messages of the thread are attached).
 */
export class LinkUnfurler {
  private readonly cache = new Map<string, LinkPreview | null>();
  private readonly inFlightByUrl = new Map<string, Promise<LinkPreview | null>>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly controllers = new Set<AbortController>();
  private readonly waiters: Array<() => void> = [];
  private activeFetches = 0;
  private stopped = false;

  constructor(private readonly d: LinkUnfurlerDeps) {}

  /** Start unfurling a node's links (no-op without URLs, without web_fetch, in air-gap, or stopped). */
  unfurl(node: Pick<Node, 'id' | 'thread_id' | 'content' | 'kind' | 'role' | 'status'>): void {
    // A preview would store its picture as an attachment.
    if (node.thread_id === THREAD_IDS.private) return;
    if (this.stopped || node.kind !== 'message' || node.status === 'streaming') return;
    if (node.role !== 'user' && node.role !== 'assistant') return;
    let urls = extractUrls(node.content);
    if (urls.length === 0 || !this.available()) return;
    if (node.role === 'assistant') {
      const allowed = this.userAuthoredUrls(node.thread_id, node.id);
      urls = urls.filter((u) => allowed.has(u));
      if (urls.length === 0) return;
    }
    if (this.inflight.size >= MAX_QUEUED_UNFURLS) return;
    const p = this.run(node.id, node.thread_id, urls)
      .catch((err: unknown) => this.d.log.warn('link unfurl failed', { node: node.id, err: errorMessage(err) }))
      .finally(() => this.inflight.delete(p));
    this.inflight.add(p);
  }

  /** Abort all in-flight fetches and wait for every started unfurl to settle. */
  async stop(): Promise<void> {
    this.stopped = true;
    while (this.waiters.length > 0) this.waiters.shift()?.();
    for (const ac of [...this.controllers]) ac.abort(new Error('link unfurler stopped'));
    await this.idle();
  }

  /** Resolves when every started unfurl settled (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  private available(): boolean {
    if (this.stopped || this.d.settings.get('airgap')) return false;
    return this.d.registry.resolve('web_fetch') !== undefined;
  }

  private userAuthoredUrls(threadId: number, beforeNodeId: number): Set<string> {
    const rows = this.d.nodes.query(
      "SELECT * FROM nodes WHERE thread_id = ? AND role = 'user' AND kind = 'message' AND id < ? ORDER BY id DESC LIMIT 50",
      threadId,
      beforeNodeId,
    );
    const allowed = new Set<string>();
    for (const r of rows) {
      for (const u of extractUrls(r.content, 50)) allowed.add(u);
    }
    return allowed;
  }

  private async acquireSlot(): Promise<boolean> {
    if (this.stopped) return false;
    if (this.activeFetches < MAX_CONCURRENT_FETCHES) {
      this.activeFetches++;
      return true;
    }
    if (this.waiters.length >= MAX_QUEUED_UNFURLS) return false;
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    if (this.stopped) return false;
    this.activeFetches++;
    return true;
  }

  private releaseSlot(): void {
    this.activeFetches = Math.max(0, this.activeFetches - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  private async run(nodeId: number, threadId: number, urls: string[]): Promise<void> {
    const previews: LinkPreview[] = [];
    for (const url of urls) {
      if (this.stopped) return;
      const p = await this.preview(url, threadId);
      if (p) previews.push(p);
    }
    if (this.stopped || previews.length === 0 || !this.d.nodes.get(nodeId)) return;
    this.d.nodes.patchData(nodeId, { link_previews: previews as unknown as JsonObject[] });
  }

  private preview(url: string, threadId: number): Promise<LinkPreview | null> {
    if (this.cache.has(url)) return Promise.resolve(this.cache.get(url) ?? null);
    const existing = this.inFlightByUrl.get(url);
    if (existing) return existing;
    const p = this.fetchPreview(url, threadId).finally(() => this.inFlightByUrl.delete(url));
    this.inFlightByUrl.set(url, p);
    return p;
  }

  private async fetchPreview(url: string, threadId: number): Promise<LinkPreview | null> {
    if (!safeExternalUrl(url)) return null;
    if (!(await this.acquireSlot())) return null;
    const tool = this.d.registry.resolve('web_fetch');
    if (!tool || this.stopped || this.d.settings.get('airgap')) {
      this.releaseSlot();
      return null;
    }
    const ac = new AbortController();
    this.controllers.add(ac);
    const timer = setTimeout(() => ac.abort(new Error('link unfurl timed out')), UNFURL_TIMEOUT_MS);
    timer.unref?.();
    let preview: LinkPreview | null = null;
    try {
      const res = await new Promise<ToolResult>((resolve, reject) => {
        const onAbort = () => reject(ac.signal.reason ?? new Error('link unfurl aborted'));
        if (ac.signal.aborted) {
          onAbort();
          return;
        }
        ac.signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve()
          .then(() =>
            tool.execute(
              { url, max_chars: 4000 },
              { runId: `unfurl:${threadId}`, threadId, trigger: 'worker', signal: ac.signal, progress: () => {} },
            ),
          )
          .then(
            (r) => {
              ac.signal.removeEventListener('abort', onAbort);
              resolve(r);
            },
            (e: unknown) => {
              ac.signal.removeEventListener('abort', onAbort);
              reject(e);
            },
          );
      });
      preview = previewFromFetch(url, res);
    } catch (err) {
      this.d.log.debug('link unfurl fetch failed', { url, err: errorMessage(err) });
      return null; // not cached: a transient failure may succeed next time
    } finally {
      clearTimeout(timer);
      this.controllers.delete(ac);
      this.releaseSlot();
    }
    this.cache.set(url, preview);
    if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value as string);
    return preview;
  }
}
