import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

// ---------------------------------------------------------------------------
// The browser driver contract (§4.10). Implemented by the agent-browser CLI driver (inside the
// ot-browser container, or on a dev machine with agent-browser installed) and by the HTTP driver
// core uses to reach the container's control server.
//
// This file and everything under ./container/ import only node built-ins: the browser image
// runs them without the workspace's dependencies.
// ---------------------------------------------------------------------------

/** Browser profile names: one persistent Chromium profile per site or account (§4.10). */
export const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const DEFAULT_PROFILE = 'default';
/** Maximum PNG screenshot size accepted from the browser driver (12 MiB). */
export const MAX_SCREENSHOT_BYTES = 12 * 1024 * 1024;

export interface PageInfo {
  url: string;
  title: string;
}

export interface RefInfo {
  role?: string;
  name?: string;
}

export interface Snapshot extends PageInfo {
  /** Accessibility tree text with `[ref=eN]` markers. */
  text: string;
  refs: Record<string, RefInfo>;
}

export interface Screenshot extends PageInfo {
  png: Buffer;
}

export interface ProfileStatus {
  profile: string;
  /** A browser session is running for the profile. */
  open: boolean;
  /** The profile is in a visible sign-in session (noVNC). */
  login: boolean;
  url?: string;
  title?: string;
}

/** Per-call options every driver operation takes. */
export interface OpOptions {
  /**
   * The caller stopped waiting (its HTTP request closed, the run was interrupted): a command still
   * queued behind others for the profile is skipped, and a running CLI step is killed.
   */
  signal?: AbortSignal;
}

export interface TypeOptions extends OpOptions {
  submit?: boolean;
  /**
   * Only fill when the page's current URL matches one of these (see `originAllowed`); checked in
   * the same queue slot as the fill, so the page cannot change in between without the ref going
   * stale. Set for text that contains a stored credential.
   */
  allowedOrigins?: string[];
}

export interface BrowserDriver {
  open(profile: string, url: string, o?: OpOptions): Promise<PageInfo>;
  snapshot(profile: string, o?: { interactive?: boolean } & OpOptions): Promise<Snapshot>;
  click(profile: string, ref: string, o?: OpOptions): Promise<PageInfo>;
  type(profile: string, ref: string, text: string, o?: TypeOptions): Promise<PageInfo>;
  select(profile: string, ref: string, value: string, o?: OpOptions): Promise<PageInfo & { selected: string[] }>;
  screenshot(profile: string, o?: { fullPage?: boolean } & OpOptions): Promise<Screenshot>;
  /** Close one profile's browser (its cookies persist), or every one. */
  close(profile?: string): Promise<void>;
  /** Show the profile's browser on the noVNC display, optionally at `url`, for the user to sign in. */
  login(profile: string, url?: string): Promise<PageInfo>;
  /** End the visible sign-in session; the browser restarts headless on the next command. */
  finishLogin(profile: string): Promise<void>;
  status(profile: string): Promise<ProfileStatus>;
  /** Profiles with a running browser. */
  sessions(): Promise<string[]>;
}

export type BrowserErrorCode =
  | 'invalid_profile'
  | 'invalid_ref'
  | 'invalid_url'
  | 'invalid_request'
  | 'stale_ref'
  | 'not_found'
  | 'covered'
  | 'timeout'
  | 'unauthorized'
  | 'forbidden'
  | 'cancelled'
  | 'unavailable'
  | 'failed';

export class BrowserError extends Error {
  override name = 'BrowserError';
  constructor(
    readonly code: BrowserErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function checkProfile(profile: unknown): string {
  if (typeof profile !== 'string' || !PROFILE_RE.test(profile)) {
    throw new BrowserError(
      'invalid_profile',
      'profile must be lowercase letters, digits, - or _ (at most 64 characters), e.g. "amc"',
    );
  }
  return profile;
}

/** `e12` or `@e12` → `@e12`; anything else is refused (refs come from browser_snapshot). */
export function normaliseRef(ref: unknown): string {
  if (typeof ref !== 'string') throw new BrowserError('invalid_ref', 'ref must be a string such as "e12"');
  const m = /^@?(e\d{1,7})$/.exec(ref.trim());
  if (!m)
    throw new BrowserError(
      'invalid_ref',
      `"${ref}" is not a snapshot ref; use a ref such as "e12" from browser_snapshot`,
    );
  return `@${m[1]}`;
}

/** The caller stopped waiting before or while a command ran. */
export function cancelled(): BrowserError {
  return new BrowserError('cancelled', 'the request was cancelled before the browser finished it');
}

/**
 * Whether `url` is on one of the sites in `patterns`, the sites a stored credential belongs to:
 *   - an origin (`https://www.amctheatres.com`, `http://192.168.1.5:8080`) matches exactly;
 *   - a bare host (`amctheatres.com`) matches https on that host and its subdomains.
 */
export function originAllowed(url: string, patterns: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase();
  for (const raw of patterns) {
    const p = raw.trim().toLowerCase();
    if (!p) continue;
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(p)) {
      try {
        if (new URL(p).origin === u.origin) return true;
      } catch {
        // not a URL: ignore the entry
      }
      continue;
    }
    const bare = p.replace(/^\*\./, '').replace(/\.$/, '');
    if (u.protocol === 'https:' && (host === bare || host.endsWith(`.${bare}`))) return true;
  }
  return false;
}

/**
 * The websockify token for the noVNC stream, derived from the control token: only core (which
 * proxies the stream behind its own auth) and the container know it, so a web page running in
 * the container's Chromium cannot attach to the display.
 */
export function vncToken(controlToken: string): string {
  return createHmac('sha256', controlToken).update('ot-browser-vnc').digest('hex');
}

/** Classify an agent-browser error message. */
export function classifyError(message: string): BrowserErrorCode {
  if (/no longer loaded|Unknown ref|take a new snapshot/i.test(message)) return 'stale_ref';
  if (/covered by/i.test(message)) return 'covered';
  if (/timed? ?out|timeout/i.test(message)) return 'timeout';
  if (/not found|no element|no match|no option/i.test(message)) return 'not_found';
  return 'failed';
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

/**
 * Validate a URL passed into the driver or container control server: only http(s) (and optionally
 * `about:blank` to clear a tab), never a flag (`-…`), `file://`, `chrome://`, or control chars.
 */
export function validateDriverUrl(raw: unknown, o: { allowBlank?: boolean } = {}): string {
  if (typeof raw !== 'string') throw new BrowserError('invalid_url', 'url must be a string');
  const text = raw.trim();
  if (!text || text.startsWith('-') || hasControlChar(text)) {
    throw new BrowserError('invalid_url', 'invalid URL');
  }
  if (o.allowBlank && text === 'about:blank') return 'about:blank';
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new BrowserError('invalid_url', `"${raw}" is not a valid URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new BrowserError('invalid_url', `only http and https pages can be opened (not ${u.protocol})`);
  }
  return u.href;
}

/**
 * The shared secret between core and the browser container's control server, kept in a 0600 file.
 * Written atomically via temp file + hard-link (falling back to rename) so a crash can never leave
 * a 0-byte token file behind. Whichever side starts first creates it.
 */
export function ensureControlToken(path: string): string {
  const read = () => readFileSync(path, 'utf8').trim();
  try {
    const t = read();
    if (t) return t;
  } catch {
    // not there yet
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('hex');
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, `${token}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, path);
    return token;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      const existing = read();
      if (existing) return existing;
      // Existing file was 0-byte (e.g. from an older interrupted run): atomically replace it.
      renameSync(tmp, path);
      return token;
    }
    if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP' || code === 'ENOSYS') {
      // Filesystem without hard links: fall back to atomic rename.
      renameSync(tmp, path);
      return read() || token;
    }
    throw err;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // already renamed or gone
    }
  }
}
