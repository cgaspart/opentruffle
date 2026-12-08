import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_PROFILE, PROFILE_RE } from './driver.js';

// ---------------------------------------------------------------------------
// Per-site navigation grants (Truffle Browser terms: the assistant uses authenticated sites
// "only after you have explicitly logged into those sites and granted it permission to navigate
// them"). Signing in is not enough: once a profile holds a sign-in (the user opened the noVNC
// sign-in for it), the browser tools only show pages of sites the user granted for that profile.
// Profiles nobody signed in to browse anonymously, as before.
//
// Stored beside the profiles (`<profiles>/.site-grants.json`, never inside a Chromium profile):
//   { "version": 1, "profiles": { "amc": { "signed_in_at": 1765..., "sites": { "amctheatres.com": 1765... } } } }
// ---------------------------------------------------------------------------

export const SITE_GRANTS_FILE = '.site-grants.json';

export interface SiteGrant {
  /** A host name; it covers the host and its subdomains ("amctheatres.com" covers "www.amctheatres.com"). */
  site: string;
  granted_at: number;
}

export interface ProfileAccess {
  profile: string;
  /** The user opened a sign-in for this profile, so its cookies may be signed in somewhere. */
  signed_in: boolean;
  signed_in_at: number | null;
  sites: SiteGrant[];
}

interface FileShape {
  version: 1;
  profiles: Record<string, { signed_in_at: number | null; sites: Record<string, number> }>;
}

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * The site a grant names, from a host or a URL: lower-cased, without `www.`, a port or a trailing
 * dot. Null when it is not a plausible host name (IP literals and bare TLDs are not sites).
 */
export function normaliseSite(input: string): string | null {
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
    raw = raw.split(/[/?#]/, 1)[0]!.replace(/:\d+$/, '');
  }
  raw = raw.replace(/\.+$/, '').replace(/^www\./, '');
  if (!HOST_RE.test(raw) || !raw.includes('.') || /^[\d.]+$/.test(raw)) return null;
  return raw;
}

/** Whether `host` is the granted site or one of its subdomains. */
export function siteCovers(site: string, host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '');
  return h === site || h.endsWith(`.${site}`);
}

export interface SiteGrants {
  access(profile: string): ProfileAccess;
  all(profiles: readonly string[]): ProfileAccess[];
  /** Record that the user is signing in with this profile. */
  markSignedIn(profile: string): ProfileAccess;
  grant(profile: string, site: string): ProfileAccess;
  revoke(profile: string, site: string): boolean;
  /** Drop everything about a profile (it was deleted). */
  forget(profile: string): void;
  /**
   * Null when the tools may show `url` in this profile, else the reason they may not: the
   * profile holds a sign-in and the user has not granted the URL's site.
   */
  check(profile: string, url: string): string | null;
}

export function createSiteGrants(o: { profilesDir: string; now: () => number }): SiteGrants {
  const file = join(o.profilesDir, SITE_GRANTS_FILE);
  let cache: FileShape | null = null;
  /** Identity of the file the cache reflects: every save renames a new file into place. */
  let cachedStamp: string | null = null;

  const stamp = (): string | null => {
    try {
      const s = statSync(file, { bigint: true });
      return `${s.ino}:${s.mtimeNs}:${s.size}`;
    } catch {
      return null;
    }
  };

  const load = (): FileShape => {
    // Another SiteGrants on the same directory (a second module instance, the CLI) may have
    // written the file since: a grant or revoke must take effect for the tools at once.
    if (cache) {
      const now = stamp();
      if (now === cachedStamp && now !== null) return cache;
      cache = null;
    }
    if (existsSync(file)) {
      // Stamped before reading: a write landing in between is picked up on the next load.
      const before = stamp();
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<FileShape>;
        const profiles: FileShape['profiles'] = {};
        for (const [p, v] of Object.entries(raw.profiles ?? {})) {
          if (!PROFILE_RE.test(p) || !v || typeof v !== 'object') continue;
          const sites: Record<string, number> = {};
          for (const [s, t] of Object.entries(v.sites ?? {})) {
            const n = normaliseSite(s);
            if (n) sites[n] = typeof t === 'number' ? t : 0;
          }
          profiles[p] = { signed_in_at: typeof v.signed_in_at === 'number' ? v.signed_in_at : null, sites };
        }
        cache = { version: 1, profiles };
        cachedStamp = before;
        return cache;
      } catch {
        // A damaged file fails closed below: every existing site profile counts as signed in.
      }
    }
    // First use (or a damaged file): site profiles created before grants existed may hold
    // sign-ins, so they start signed in with nothing granted. "default" is the anonymous profile.
    const profiles: FileShape['profiles'] = {};
    if (existsSync(o.profilesDir)) {
      for (const d of readdirSync(o.profilesDir, { withFileTypes: true })) {
        if (d.isDirectory() && PROFILE_RE.test(d.name) && d.name !== DEFAULT_PROFILE) {
          profiles[d.name] = { signed_in_at: o.now(), sites: {} };
        }
      }
    }
    cache = { version: 1, profiles };
    save();
    return cache;
  };

  const save = () => {
    if (!cache) return;
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    cachedStamp = stamp();
  };

  const view = (profile: string): ProfileAccess => {
    const p = load().profiles[profile];
    return {
      profile,
      signed_in: p?.signed_in_at != null,
      signed_in_at: p?.signed_in_at ?? null,
      sites: Object.entries(p?.sites ?? {})
        .map(([site, granted_at]) => ({ site, granted_at }))
        .sort((a, b) => a.site.localeCompare(b.site)),
    };
  };

  const entry = (profile: string) => {
    if (!PROFILE_RE.test(profile)) throw new Error(`invalid profile "${profile}"`);
    const f = load();
    f.profiles[profile] ??= { signed_in_at: null, sites: {} };
    return f.profiles[profile]!;
  };

  return {
    access: view,
    all: (profiles) => {
      const names = new Set([...profiles, ...Object.keys(load().profiles)]);
      return [...names].sort().map(view);
    },
    markSignedIn(profile) {
      const e = entry(profile);
      if (e.signed_in_at == null) {
        e.signed_in_at = o.now();
        save();
      }
      return view(profile);
    },
    grant(profile, site) {
      const s = normaliseSite(site);
      if (!s) throw new Error(`"${site}" is not a site name`);
      const e = entry(profile);
      e.sites[s] = o.now();
      save();
      return view(profile);
    },
    revoke(profile, site) {
      const s = normaliseSite(site);
      const e = load().profiles[profile];
      if (!s || !e || e.sites[s] === undefined) return false;
      delete e.sites[s];
      save();
      return true;
    },
    forget(profile) {
      const f = load();
      if (f.profiles[profile]) {
        delete f.profiles[profile];
        save();
      }
    },
    check(profile, url) {
      const a = view(profile);
      if (!a.signed_in) return null;
      let host: string;
      try {
        const u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
        host = u.hostname;
      } catch {
        return null;
      }
      if (a.sites.some((g) => siteCovers(g.site, host))) return null;
      const site = normaliseSite(host) ?? host;
      return `Profile "${profile}" holds the user's sign-in, and the user has not allowed browsing ${site} with it. Ask them to allow ${site} for the "${profile}" profile in Settings → Browser (/settings/browser), or use a profile without a sign-in.`;
    },
  };
}
