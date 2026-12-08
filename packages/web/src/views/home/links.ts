import { API_PREFIX } from '@opentruffle/shared';

/**
 * Where a card link or `navigate` action goes (shared/cards.ts CardAction). Card content is
 * written by the proactive run, which ingested content can steer, so every href is classified
 * and anything that is not an in-app path or an http(s) URL is refused (`javascript:`,
 * `data:`, protocol-relative `//host` and so on).
 */
export type HrefTarget =
  /** An in-app screen, opened with the router (`/convo?node=123`, `/settings/system#updates`). */
  | { kind: 'route'; path: string; search: Record<string, string>; hash: string }
  /** A page served by the box itself outside the SPA (`/api/browser/vnc?profile=x`), new tab. */
  | { kind: 'server'; url: string }
  /** An outside site, new tab without opener or referrer. */
  | { kind: 'external'; url: string }
  | { kind: 'invalid' };

export function classifyHref(href: string): HrefTarget {
  const h = href.trim();
  if (/^https?:\/\//i.test(h)) {
    try {
      return { kind: 'external', url: new URL(h).toString() };
    } catch {
      return { kind: 'invalid' };
    }
  }
  if (!h.startsWith('/') || h.startsWith('//') || h.startsWith('/\\')) return { kind: 'invalid' };
  let u: URL;
  try {
    u = new URL(h, 'http://app.invalid');
  } catch {
    return { kind: 'invalid' };
  }
  if (u.origin !== 'http://app.invalid') return { kind: 'invalid' };
  if (u.pathname === API_PREFIX || u.pathname.startsWith(`${API_PREFIX}/`)) {
    return { kind: 'server', url: `${u.pathname}${u.search}${u.hash}` };
  }
  const search: Record<string, string> = {};
  for (const [k, v] of u.searchParams) search[k] = v;
  return { kind: 'route', path: u.pathname, search, hash: u.hash.replace(/^#/, '') };
}

/** Same-origin attachment URL path, as `api.attachmentUrl` builds it. */
const ATTACHMENT = new RegExp(`^${API_PREFIX.replace(/\//g, '\\/')}\\/attachments\\/[a-f0-9]{64}(?:\\/thumb)?$`);

export type ImageSource =
  /** Loads at once: the box's own attachment store. */
  | { kind: 'local'; src: string }
  /** Loads only after the person asks: an outside host could log the request. */
  | { kind: 'remote'; src: string; host: string }
  | { kind: 'none' };

/**
 * Image URLs on cards follow the Convo markdown rule (lib/markdown.ts): nothing outside the box
 * loads without a click, so a steered card cannot exfiltrate data by being rendered.
 */
export function classifyImage(src: string | undefined | null): ImageSource {
  if (!src) return { kind: 'none' };
  const s = src.trim();
  if (ATTACHMENT.test(s)) return { kind: 'local', src: s };
  if (/^https:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      return { kind: 'remote', src: u.toString(), host: u.hostname.replace(/^www\./, '') };
    } catch {
      return { kind: 'none' };
    }
  }
  return { kind: 'none' };
}
