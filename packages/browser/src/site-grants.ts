import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import type { ProfileAccess } from '@opentruffle/shared';
import { DEFAULT_PROFILE, PROFILE_RE } from './driver.js';
import { blockedIp, isLocalNetworkHost, normaliseHost } from './urls.js';

// ---------------------------------------------------------------------------
// Per-site navigation grants (Truffle Browser terms: the assistant uses authenticated sites
// "only after you have explicitly logged into those sites and granted it permission to navigate
// them"). Signing in is not enough: once a profile holds a sign-in (the user opened the noVNC
// sign-in for it), the browser tools only show pages of sites the user granted for that profile.
// Profiles nobody signed in to browse anonymously, as before.
//
// Stored OUTSIDE the container-mounted `/profiles` volume (default:
// `<dirname(profilesDir)>/site-grants.json`) so an in-container Chromium compromise cannot
// rewrite or corrupt site grants:
//   { "version": 1, "profiles": { "amc": { "signed_in_at": 1765..., "sites": { "amctheatres.com": 1765... } } } }
// ---------------------------------------------------------------------------

export const SITE_GRANTS_FILE = 'site-grants.json';
/** Legacy path inside `/profiles` from older releases; migrated once to the host-only path. */
export const LEGACY_SITE_GRANTS_FILE = '.site-grants.json';

/** A grant and a profile's access: the shared contract (`GET /browser/profiles`). */
export type { ProfileAccess, SiteGrant } from '@opentruffle/shared';

interface FileShape {
  version: 1;
  profiles: Record<string, { signed_in_at: number | null; sites: Record<string, number> }>;
}

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * Multi-label public suffixes and shared hosting platforms that must never be granted as a whole
 * site (e.g. granting `co.uk` or `github.io` would grant every unrelated site under it).
 */
const PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // Country-code second-level domains
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'me.uk',
  'net.uk',
  'ltd.uk',
  'plc.uk',
  'sch.uk',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'asn.au',
  'id.au',
  'co.nz',
  'net.nz',
  'org.nz',
  'govt.nz',
  'ac.nz',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'ed.jp',
  'gr.jp',
  'lg.jp',
  'com.br',
  'net.br',
  'org.br',
  'gov.br',
  'edu.br',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'com.hk',
  'org.hk',
  'gov.hk',
  'edu.hk',
  'com.tw',
  'org.tw',
  'gov.tw',
  'edu.tw',
  'com.sg',
  'org.sg',
  'gov.sg',
  'edu.sg',
  'co.kr',
  'or.kr',
  'go.kr',
  'ac.kr',
  'co.in',
  'net.in',
  'org.in',
  'gov.in',
  'ac.in',
  'co.za',
  'org.za',
  'gov.za',
  'ac.za',
  'com.mx',
  'org.mx',
  'gob.mx',
  'edu.mx',
  'com.ar',
  'org.ar',
  'gob.ar',
  'com.co',
  'org.co',
  'gov.co',
  'com.pe',
  'com.tr',
  'org.tr',
  'gov.tr',
  'com.ua',
  'org.ua',
  'com.pl',
  'net.pl',
  'org.pl',
  'co.il',
  'org.il',
  'ac.il',
  'co.id',
  'or.id',
  'go.id',
  'ac.id',
  'com.my',
  'org.my',
  'gov.my',
  'com.ph',
  'org.ph',
  'gov.ph',
  'com.vn',
  'org.vn',
  'gov.vn',
  'co.th',
  'or.th',
  'go.th',
  'ac.th',
  'com.ng',
  'org.ng',
  'gov.ng',
  'com.eg',
  'com.sa',
  'com.ae',
  'eu.org',
  'com.es',
  'nom.es',
  'org.es',
  'gob.es',
  'edu.es',
  'asso.fr',
  'gouv.fr',
  'tm.fr',
  'com.de',
  // Shared hosting / multi-tenant platforms (PSL private section)
  'github.io',
  'gitlab.io',
  'bitbucket.io',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'workers.dev',
  'r2.dev',
  'herokuapp.com',
  'fly.dev',
  'onrender.com',
  'appspot.com',
  'web.app',
  'firebaseapp.com',
  'cloudfront.net',
  'amazonaws.com',
  's3.amazonaws.com',
  'azurewebsites.net',
  'deno.dev',
  'railway.app',
  'glitch.me',
  'repl.co',
  'replit.dev',
  'surge.sh',
  'blogspot.com',
  'wordpress.com',
  'tumblr.com',
  'myshopify.com',
  'ts.net',
  'ngrok.io',
  'ngrok-free.app',
  'trycloudflare.com',
  // Local-network suffixes as bare roots
  'home.arpa',
]);

function isPublicSuffix(host: string): boolean {
  return PUBLIC_SUFFIXES.has(host);
}

function isForbiddenHost(host: string): boolean {
  return (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'host.containers.internal' ||
    host === 'internal' ||
    host.endsWith('.internal') ||
    blockedIp(host)
  );
}

function effectivePort(u: URL): string {
  if (u.port) return u.port;
  return u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '';
}

function formatOrigin(protocol: string, host: string, port: string): string {
  const defaultPort = protocol === 'https:' ? '443' : '80';
  const bracketed = isIP(host) === 6 ? `[${host}]` : host;
  const suffix = port && port !== defaultPort ? `:${port}` : '';
  return `${protocol}//${bracketed}${suffix}`;
}

/**
 * Normalise a site grant from a host or URL:
 *   - Default-port HTTPS public domains (`https://www.amctheatres.com/…`, `amctheatres.com`)
 *     normalise to bare domains (`amctheatres.com`), matching only `https:` port 443 and subdomains.
 *   - Non-default ports (`https://shop.example.com:8443`, `shop.example.com:8443/path`), explicit
 *     `http://` sites, and explicit LAN IP / single-label LAN host URLs (`http://192.168.1.5:8080`,
 *     `http://nas/login`) normalise to exact origins (`scheme://host[:port]`).
 *   - Rejects public suffix eTLDs (`co.uk`, `www.co.uk`, `github.io`, `vercel.app`, …), bare IPs
 *     without a scheme, `localhost`, `*.internal`, loopback/metadata/public IPs, and non-http(s).
 */
export function normaliseSite(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      return null;
    }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    const host = normaliseHost(u.hostname);
    if (isForbiddenHost(host)) return null;

    // Explicit LAN IP literal (RFC 1918 / ULA, never loopback/metadata/Tailscale/public).
    if (isIP(host) !== 0) {
      if (!isLocalNetworkHost(host)) return null;
      return formatOrigin(u.protocol, host, u.port);
    }
    if (!HOST_RE.test(host) || /^[\d.]+$/.test(host)) return null;

    // Single-label LAN host (e.g. `http://nas` or `https://router:8443`).
    if (!host.includes('.')) {
      if (!isLocalNetworkHost(host)) return null;
      return formatOrigin(u.protocol, host, u.port);
    }

    // Reject public suffixes both before and after stripping `www.`.
    if (isPublicSuffix(host)) return null;
    const stripped = host.replace(/^www\./, '');
    if (!stripped.includes('.') || isPublicSuffix(stripped)) return null;

    // Default-port HTTPS domain → bare domain grant (matches https:// on default port & subdomains).
    if (u.protocol === 'https:' && (!u.port || u.port === '443')) {
      return stripped;
    }
    // Explicit http:// or non-default port → exact origin grant.
    return formatOrigin(u.protocol, host, u.port);
  }

  // Reject any other URI scheme (`file:///`, `javascript:`, `data:`, etc.), while allowing `host:port`.
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[^/:?#]+:\d+(?:[/?#]|$)/.test(trimmed)) {
    return null;
  }

  const authority = trimmed.toLowerCase().split(/[/?#]/, 1)[0]!;
  const portMatch = /^(.+):(\d+)$/.exec(authority);
  const rawHost = portMatch ? portMatch[1]! : authority;
  const port = portMatch ? portMatch[2]! : '';
  if (port) {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  }
  const host = normaliseHost(rawHost);
  if (isForbiddenHost(host)) return null;
  // Bare IPs and bare single-label names require an explicit http(s):// origin.
  if (isIP(host) !== 0 || /^[\d.]+$/.test(host) || !host.includes('.') || !HOST_RE.test(host)) return null;

  if (isPublicSuffix(host)) return null;
  const stripped = host.replace(/^www\./, '');
  if (!stripped.includes('.') || isPublicSuffix(stripped)) return null;

  if (port && port !== '443') {
    return formatOrigin('https:', stripped, port);
  }
  return stripped;
}

/** Whether a granted `site` covers a parsed `http(s):` URL (enforcing scheme & port). */
export function siteCoversUrl(site: string, u: URL): boolean {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = normaliseHost(u.hostname);
  if (!host || isForbiddenHost(host)) return false;

  if (/^https?:\/\//i.test(site)) {
    let g: URL;
    try {
      g = new URL(site);
    } catch {
      return false;
    }
    return u.protocol === g.protocol && host === normaliseHost(g.hostname) && effectivePort(u) === effectivePort(g);
  }

  if (host !== site && !host.endsWith(`.${site}`)) return false;
  // Public domain grants require HTTPS on the default port (443); local-network domain grants
  // (e.g. `router.local`) allow default-port HTTPS or HTTP.
  if (!isLocalNetworkHost(site)) {
    return u.protocol === 'https:' && effectivePort(u) === '443';
  }
  return (
    (u.protocol === 'https:' && effectivePort(u) === '443') || (u.protocol === 'http:' && effectivePort(u) === '80')
  );
}

/** Whether `hostOrUrl` is covered by the granted `site` (accepts a bare host or full URL). */
export function siteCovers(site: string, hostOrUrl: string): boolean {
  if (/^https?:\/\//i.test(hostOrUrl)) {
    try {
      return siteCoversUrl(site, new URL(hostOrUrl));
    } catch {
      return false;
    }
  }
  if (/^https?:\/\//i.test(site)) return false;
  const h = normaliseHost(hostOrUrl);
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

export function createSiteGrants(o: { profilesDir: string; grantsFile?: string; now: () => number }): SiteGrants {
  const profilesDir = resolve(o.profilesDir);
  // Store grants outside `/profiles` by default so an un-sandboxed browser inside the container
  // cannot rewrite its own permissions (N-CR-3).
  const file = resolve(o.grantsFile ?? join(dirname(profilesDir), SITE_GRANTS_FILE));
  const legacyFile = join(profilesDir, LEGACY_SITE_GRANTS_FILE);
  let cache: FileShape | null = null;
  /** Identity of the file the cache reflects: every save renames a new file into place. */
  let cachedStamp: string | null = null;

  const stamp = (target = file): string | null => {
    try {
      const s = statSync(target, { bigint: true });
      return `${s.ino}:${s.mtimeNs}:${s.size}`;
    } catch {
      return null;
    }
  };

  const parseFile = (rawText: string): FileShape => {
    const raw = JSON.parse(rawText) as Partial<FileShape> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) {
      throw new Error('invalid site grants shape');
    }
    if (
      raw.profiles !== undefined &&
      (typeof raw.profiles !== 'object' || raw.profiles === null || Array.isArray(raw.profiles))
    ) {
      throw new Error('invalid site grants profiles');
    }
    const profiles: FileShape['profiles'] = {};
    for (const [p, v] of Object.entries(raw.profiles ?? {})) {
      if (!PROFILE_RE.test(p) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      const sites: Record<string, number> = {};
      for (const [s, t] of Object.entries(v.sites ?? {})) {
        const n = normaliseSite(s);
        if (n) sites[n] = typeof t === 'number' ? t : 0;
      }
      profiles[p] = { signed_in_at: typeof v.signed_in_at === 'number' ? v.signed_in_at : null, sites };
    }
    return { version: 1, profiles };
  };

  /** Fail-closed in-memory state used when the grants file is corrupt or unreadable (never saved). */
  const failClosedState = (): FileShape => {
    const now = o.now();
    const profiles: FileShape['profiles'] = {
      [DEFAULT_PROFILE]: { signed_in_at: now, sites: {} },
    };
    try {
      if (existsSync(profilesDir)) {
        for (const d of readdirSync(profilesDir, { withFileTypes: true })) {
          if (d.isDirectory() && PROFILE_RE.test(d.name)) {
            profiles[d.name] = { signed_in_at: now, sites: {} };
          }
        }
      }
    } catch {
      // keep DEFAULT_PROFILE fail-closed
    }
    return { version: 1, profiles };
  };

  const writeAtomically = (shape: FileShape) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(shape, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    cachedStamp = stamp();
  };

  const save = () => {
    if (!cache) return;
    writeAtomically(cache);
  };

  const load = (): { shape: FileShape; failClosed: boolean } => {
    // Another SiteGrants on the same file (a second module instance, the CLI) may have written it
    // since: a grant or revoke must take effect for the tools at once.
    if (cache) {
      const now = stamp();
      if (now === cachedStamp && now !== null) return { shape: cache, failClosed: false };
      cache = null;
      cachedStamp = null;
    }

    // Read the primary grants file if present.
    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Transient/permission error: fail closed in memory WITHOUT overwriting disk.
        return { shape: failClosedState(), failClosed: true };
      }
    }

    if (stat !== null) {
      if (!stat.isFile()) {
        // Symlink or directory where the grants file should be: fail closed without clobbering.
        return { shape: failClosedState(), failClosed: true };
      }
      const before = stamp();
      try {
        cache = parseFile(readFileSync(file, 'utf8'));
        cachedStamp = before;
        return { shape: cache, failClosed: false };
      } catch {
        // Damaged file or transient read error: fail closed in memory (including DEFAULT_PROFILE)
        // WITHOUT overwriting the file on disk.
        cache = null;
        cachedStamp = null;
        return { shape: failClosedState(), failClosed: true };
      }
    }

    // One-time safe migration from legacy `<profilesDir>/.site-grants.json` if present as a regular file.
    if (legacyFile !== file) {
      let legacyStat: ReturnType<typeof lstatSync> | null = null;
      try {
        legacyStat = lstatSync(legacyFile);
      } catch {
        legacyStat = null;
      }
      if (legacyStat?.isFile()) {
        try {
          cache = parseFile(readFileSync(legacyFile, 'utf8'));
          writeAtomically(cache);
          rmSync(legacyFile, { force: true });
          return { shape: cache, failClosed: false };
        } catch {
          // Corrupt legacy file: fail closed in memory without clobbering.
          cache = null;
          cachedStamp = null;
          return { shape: failClosedState(), failClosed: true };
        }
      }
    }

    // First use: site profiles created before grants existed may hold sign-ins, so they start
    // signed in with nothing granted. "default" is the anonymous profile.
    const profiles: FileShape['profiles'] = {};
    if (existsSync(profilesDir)) {
      for (const d of readdirSync(profilesDir, { withFileTypes: true })) {
        if (d.isDirectory() && PROFILE_RE.test(d.name) && d.name !== DEFAULT_PROFILE) {
          profiles[d.name] = { signed_in_at: o.now(), sites: {} };
        }
      }
    }
    cache = { version: 1, profiles };
    save();
    return { shape: cache, failClosed: false };
  };

  const view = (profile: string): ProfileAccess => {
    const { shape, failClosed } = load();
    const p = shape.profiles[profile];
    if (failClosed && !p) {
      return { profile, signed_in: true, signed_in_at: o.now(), sites: [] };
    }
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
    const loaded = load();
    if (loaded.failClosed) {
      throw new Error('site grants file is damaged or unreadable; refusing to overwrite it');
    }
    loaded.shape.profiles[profile] ??= { signed_in_at: null, sites: {} };
    return loaded.shape.profiles[profile]!;
  };

  return {
    access: view,
    all: (profiles) => {
      const { shape } = load();
      const names = new Set([...profiles, ...Object.keys(shape.profiles)]);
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
      const loaded = load();
      if (loaded.failClosed) return false;
      const e = loaded.shape.profiles[profile];
      if (!s || !e || e.sites[s] === undefined) return false;
      delete e.sites[s];
      save();
      return true;
    },
    forget(profile) {
      const loaded = load();
      if (loaded.failClosed) return;
      if (loaded.shape.profiles[profile]) {
        delete loaded.shape.profiles[profile];
        save();
      }
    },
    check(profile, url) {
      const a = view(profile);
      if (!a.signed_in) return null;
      if (!url?.trim()) {
        return `Profile "${profile}" holds the user's sign-in and cannot browse an unknown or empty page.`;
      }
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        return `Profile "${profile}" holds the user's sign-in and cannot browse an invalid URL.`;
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return `Profile "${profile}" holds the user's sign-in and cannot browse ${u.protocol} pages.`;
      }
      if (a.sites.some((g) => siteCoversUrl(g.site, u))) return null;
      const site = normaliseSite(u.href) ?? (normaliseHost(u.hostname) || u.href);
      return `Profile "${profile}" holds the user's sign-in, and the user has not allowed browsing ${site} with it. Ask them to allow ${site} for the "${profile}" profile in Settings → Browser (/settings/browser), or use a profile without a sign-in.`;
    },
  };
}
