/**
 * Settings → Browser helpers (pure, unit-tested). Profiles are the local browser's persistent
 * Chromium profiles, one per site or account (§4.10); the box's rules for names and sites live in
 * packages/browser (driver.ts PROFILE_RE, site-grants.ts normaliseSite) and are mirrored here so
 * the form can explain a bad value before asking the box.
 */

export const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function validProfileName(name: string): boolean {
  return PROFILE_RE.test(name);
}

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** A site name from what the person typed (a host or a URL), as the box stores it; null if not one. */
export function normaliseSiteInput(input: string): string | null {
  let raw = input.trim().toLowerCase();
  if (!raw) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(raw)) {
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      raw = u.hostname;
    } catch {
      return null;
    }
  } else {
    raw = (raw.split(/[/?#]/, 1)[0] ?? '').replace(/:\d+$/, '');
  }
  raw = raw.replace(/\.+$/, '').replace(/^www\./, '');
  if (!HOST_RE.test(raw) || !raw.includes('.') || /^[\d.]+$/.test(raw)) return null;
  return raw;
}

/** A profile name suggested for a site: `www.amctheatres.com` → `amctheatres`. */
export function profileForSite(site: string): string {
  const parts = site.toLowerCase().split('.').filter(Boolean);
  const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'ac', 'edu']);
  let label = parts.length >= 2 ? parts[parts.length - 2]! : (parts[0] ?? '');
  if (parts.length >= 3 && SECOND_LEVEL.has(label)) label = parts[parts.length - 3]!;
  const clean = label
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64);
  return validProfileName(clean) ? clean : 'site';
}

/** The page the sign-in window opens first: the first allowed site, else nothing (a blank page). */
export function signInStartUrl(sites: readonly { site: string }[]): string | undefined {
  const first = sites[0]?.site;
  return first ? `https://${first}/` : undefined;
}
