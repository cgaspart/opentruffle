/**
 * Declarative Web Push payload handling (§3.5), shared by the service worker and tests. iOS
 * 18.4+ shows these without a service worker; elsewhere `sw.ts` parses the same JSON.
 *
 *   {"web_push":8030,"notification":{"title":"…","body":"…","navigate":"https://…","tag":"card:abc"},"app_badge":"3"}
 *
 * Kept free of zod and DOM types so the service worker bundle stays small.
 */

export interface ParsedPush {
  title: string;
  body: string;
  /** Absolute URL to open on click; always same-origin after `resolveNavigate`. */
  navigate: string;
  tag?: string;
  silent: boolean;
  /** Integer badge count, or null to leave the badge alone. */
  badge: number | null;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * Only same-origin targets are followed; anything else falls back to the app root so a payload
 * cannot send the user to another site.
 */
export function resolveNavigate(navigate: string | undefined, origin: string): string {
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    return '/';
  }
  const fallback = `${base.origin}/`;
  if (!navigate) return fallback;
  try {
    const u = new URL(navigate, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return fallback;
    if (!u.pathname.startsWith('/')) return fallback;
    if (u.origin === base.origin) return u.href;
    // A payload built with the box's other hostname (LAN vs tailnet) keeps its path,
    // provided the re-parsed target still resolves strictly to this origin.
    const out = new URL(`${u.pathname}${u.search}${u.hash}`, base);
    return out.origin === base.origin ? out.href : fallback;
  } catch {
    return fallback;
  }
}

export function parseBadge(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return null;
}

/** Parse a push message body (JSON text). Falls back to plain text as the title. */
export function parsePushPayload(text: string | null | undefined, origin: string): ParsedPush | null {
  if (!text) return null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { title: text.slice(0, 120), body: '', navigate: `${origin}/`, silent: false, badge: null };
  }
  if (!json || typeof json !== 'object') return null;
  const o = json as Record<string, unknown>;
  const n = (o.notification && typeof o.notification === 'object' ? o.notification : o) as Record<string, unknown>;
  const title = str(n.title);
  if (!title) return null;
  const tag = str(n.tag);
  return {
    title,
    body: str(n.body) ?? '',
    navigate: resolveNavigate(str(n.navigate) ?? str(n.link), origin),
    ...(tag ? { tag } : {}),
    silent: n.silent === true,
    badge: parseBadge(o.app_badge),
  };
}
