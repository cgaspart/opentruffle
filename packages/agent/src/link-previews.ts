import type { JsonObject, LinkPreview, Logger, Node, SettingsRepo, ToolResult } from '@opentruffle/shared';
import type { NodeStore } from './nodes.js';
import type { Registry } from './tools/registry.js';
import { errorMessage, truncate } from './util.js';

/** Previews per message (the first URLs in reading order). */
export const MAX_PREVIEWS_PER_MESSAGE = 3;
/** Per-URL fetch budget; an unfurl never delays anything else. */
export const UNFURL_TIMEOUT_MS = 10_000;
const CACHE_SIZE = 256;

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

/** http(s) URLs of a message in order, deduplicated, without trailing punctuation. */
export function extractUrls(text: string, max = MAX_PREVIEWS_PER_MESSAGE): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    // Trailing punctuation of the sentence, and an unbalanced closing bracket (markdown links).
    for (;;) {
      const last = url.at(-1)!;
      if ('.,;:!?\'"*_'.includes(last)) url = url.slice(0, -1);
      else if (last === ')' && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0))
        url = url.slice(0, -1);
      else if (last === ']' || last === '>') url = url.slice(0, -1);
      else break;
    }
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    } catch {
      continue;
    }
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

function absolute(url: string | undefined, base: string): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url, base);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A LinkPreview from a `web_fetch` result. The result's shape is the connector's (§4.2 lists only
 * the tool's arguments), so OpenGraph fields are read from `data` (flat, or under `og`/`meta`/
 * `metadata`, with `og:`-prefixed or plain keys), falling back to the Readability text: a
 * `Title:` line or the first heading, and the first paragraph. Null when nothing usable came back.
 */
export function previewFromFetch(url: string, res: ToolResult): LinkPreview | null {
  if (res.isError) return null;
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
  const img = absolute(image, url);
  if (img) preview.image_url = img;
  if (site) preview.site_name = truncate(site, 80, '…');
  else {
    try {
      preview.site_name = new URL(url).hostname.replace(/^www\./, '');
    } catch {
      // unreachable: extractUrls only yields valid URLs
    }
  }
  return preview;
}

export interface LinkUnfurlerDeps {
  nodes: NodeStore;
  registry: Registry;
  settings: SettingsRepo;
  log: Logger;
}

/**
 * Link unfurling (C6 rich link card, C14 link previews): URLs in a stored user or assistant
 * message are fetched through the registered `web_fetch` tool (connectors/web; disabled in
 * air-gap mode) and the OpenGraph metadata lands in the node's `data.link_previews`
 * (a `node.updated` event). Best effort and off the hot path: failures only cost the card.
 */
export class LinkUnfurler {
  private readonly cache = new Map<string, LinkPreview | null>();
  private readonly inflight = new Set<Promise<void>>();

  constructor(private readonly d: LinkUnfurlerDeps) {}

  /** Start unfurling a node's links (no-op without URLs, without web_fetch or in air-gap). */
  unfurl(node: Pick<Node, 'id' | 'thread_id' | 'content' | 'kind' | 'role' | 'status'>): void {
    if (node.kind !== 'message' || (node.role !== 'user' && node.role !== 'assistant')) return;
    if (node.status === 'streaming') return;
    const urls = extractUrls(node.content);
    if (urls.length === 0 || !this.available()) return;
    const p = this.run(node.id, node.thread_id, urls)
      .catch((err: unknown) => this.d.log.warn('link unfurl failed', { node: node.id, err: errorMessage(err) }))
      .finally(() => this.inflight.delete(p));
    this.inflight.add(p);
  }

  /** Resolves when every started unfurl settled (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  private available(): boolean {
    if (this.d.settings.get('airgap')) return false;
    return this.d.registry.resolve('web_fetch') !== undefined;
  }

  private async run(nodeId: number, threadId: number, urls: string[]): Promise<void> {
    const previews: LinkPreview[] = [];
    for (const url of urls) {
      const p = await this.preview(url, threadId);
      if (p) previews.push(p);
    }
    if (previews.length === 0 || !this.d.nodes.get(nodeId)) return;
    this.d.nodes.patchData(nodeId, { link_previews: previews as unknown as JsonObject[] });
  }

  private async preview(url: string, threadId: number): Promise<LinkPreview | null> {
    if (this.cache.has(url)) return this.cache.get(url) ?? null;
    const tool = this.d.registry.resolve('web_fetch');
    if (!tool || this.d.settings.get('airgap')) return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('link unfurl timed out')), UNFURL_TIMEOUT_MS);
    let preview: LinkPreview | null = null;
    try {
      const res = await Promise.race([
        tool.execute(
          { url, max_chars: 4000 },
          { runId: `unfurl:${threadId}`, threadId, trigger: 'worker', signal: ac.signal, progress: () => {} },
        ),
        new Promise<never>((_, reject) =>
          ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true }),
        ),
      ]);
      preview = previewFromFetch(url, res);
    } catch (err) {
      this.d.log.debug('link unfurl fetch failed', { url, err: errorMessage(err) });
      return null; // not cached: a transient failure may succeed next time
    } finally {
      clearTimeout(timer);
    }
    this.cache.set(url, preview);
    if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value as string);
    return preview;
  }
}
