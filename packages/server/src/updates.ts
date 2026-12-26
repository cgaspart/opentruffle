import { randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  type CardStore,
  type Clock,
  type Logger,
  type Notifier,
  type OtConfig,
  PATHS,
  type SettingsRepo,
  type UpdateInfo,
  UpdateLastResult,
} from '@opentruffle/shared';
import { parse as parseToml } from 'smol-toml';
import { type CommandRunner, commandError } from './commands.js';
import type { ServerState } from './state.js';

const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;
const MAX_NOTES = 8000;
/** Max release metadata JSON size (1 MiB). */
export const MAX_RELEASE_JSON_BYTES = 1024 * 1024;
/** Max minisign signature file size (64 KiB). */
export const MAX_SIG_BYTES = 64 * 1024;
/** Max release tarball size (8 GiB). */
export const MAX_TARBALL_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_REDIRECTS = 5;

function isPrivateOrSpecialIp(ip: string): boolean {
  const clean = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice(7);
    if (isIP(mapped) === 4) return isPrivateOrSpecialIp(mapped);
    // Hex form of IPv4-mapped IPv6 (e.g. ::ffff:7f00:1)
    return true;
  }
  if (isIP(clean) === 4) {
    const parts = clean.split('.').map(Number);
    const [a = 0, b = 0, c = 0] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 192 && b === 0 && c === 2) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (isIP(clean) === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // ULA
    if (/^fe[89ab]/.test(clean)) return true; // link-local
    if (clean.startsWith('ff')) return true; // multicast
    if (clean.startsWith('100::')) return true; // discard
    if (clean.startsWith('2001:db8:')) return true; // documentation
    return false;
  }
  return true;
}

/** Validate that an update/download URL is a public `https:` URL (blocking HTTP downgrade & SSRF). */
export async function assertPublicHttpsUrl(raw: string, resolveDns: boolean): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`invalid update URL: ${raw}`);
  }
  if (u.protocol !== 'https:') throw new Error(`update URL must use https: (${u.protocol})`);
  if (u.username || u.password) throw new Error('update URL must not embed credentials');
  const host = u.hostname
    .toLowerCase()
    .replace(/\.+$/, '')
    .replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`refusing non-public update host: ${host}`);
  }
  if (isIP(host) !== 0) {
    if (isPrivateOrSpecialIp(host)) throw new Error(`refusing private update IP: ${host}`);
    return u;
  }
  if (resolveDns) {
    const addrs = await dnsLookup(host, { all: true });
    if (addrs.length === 0) throw new Error(`update host did not resolve: ${host}`);
    for (const a of addrs) {
      if (isPrivateOrSpecialIp(a.address)) {
        throw new Error(`refusing update host resolving to private IP: ${host}`);
      }
    }
  }
  return u;
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  const cl = res.headers.get('content-length');
  if (cl !== null) {
    const n = Number(cl);
    if (Number.isFinite(n) && n > maxBytes) throw new Error(`response exceeds ${maxBytes} bytes`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const buf = Buffer.concat(chunks);
  return buf.toString('utf8');
}

/** Compare `a` and `b` as semver (prerelease < release, +build ignored); NaN-safe. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const noBuild = v.replace(/^v/, '').split('+', 1)[0] ?? '';
    const [core = '', pre] = noBuild.split('-', 2) as [string, string | undefined];
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre.localeCompare(y.pre, 'en', { numeric: true });
}

/** The upstream repository (deploy/engines/versions.env OT_GITHUB_REPO_DEFAULT). */
export const DEFAULT_GITHUB_REPO = 'cgaspart/opentruffle';

/** GitHub `owner/name`, with the installer's rules (deploy/lib/config.sh ot_valid_github_repo). */
export const isGithubRepo = (v: string): boolean => /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/.test(v);

export interface UpdateRepoOptions {
  env?: Record<string, string | undefined>;
  /** opentruffle.toml to read `[updates] repo` from; default `$OT_CONFIG`, else /etc/opentruffle/opentruffle.toml if present; null skips it. */
  configFile?: string | null;
  log?: Logger;
}

/**
 * The GitHub repository whose releases core checks, resolved as the installer does
 * (deploy/lib/config.sh ot_github_repo): `OT_GITHUB_REPO`, else `[updates] repo` in
 * opentruffle.toml (the installer records a fork's repository there), else upstream. The shared
 * OtConfig schema has no `updates.repo` and strips unknown keys, so the key is read from the file.
 * A malformed value is logged and skipped.
 */
export function resolveUpdateRepo(o: UpdateRepoOptions = {}): string {
  const env = o.env ?? process.env;
  const fromEnv = env.OT_GITHUB_REPO?.trim();
  if (fromEnv) {
    if (isGithubRepo(fromEnv)) return fromEnv;
    o.log?.warn('ignoring a malformed OT_GITHUB_REPO', { value: fromEnv });
  }
  const file =
    o.configFile === undefined
      ? (env.OT_CONFIG ?? (existsSync(PATHS.configFile) ? PATHS.configFile : null))
      : o.configFile;
  if (file && existsSync(file)) {
    try {
      const updates = (parseToml(readFileSync(file, 'utf8')) as { updates?: { repo?: unknown } }).updates;
      const repo = updates?.repo;
      if (typeof repo === 'string' && isGithubRepo(repo.trim())) return repo.trim();
      if (repo !== undefined) o.log?.warn('ignoring a malformed [updates] repo', { file, value: String(repo) });
    } catch (err) {
      o.log?.warn('cannot read [updates] repo', { file, err: (err as Error).message });
    }
  }
  return DEFAULT_GITHUB_REPO;
}

/** Settings seed for first boot: `[updates] check = true` in the toml opts in (core.ts). */
export const updateCheckSeed = (c: Pick<OtConfig, 'updates'>): { update_check?: true } =>
  c.updates.check ? { update_check: true } : {};

/** server_state key: the `<version>:<downloaded>` the owner was last told about. */
const ANNOUNCED_KEY = 'updates.announced';
/** server_state key: the version whose download the owner was last told had started. */
const ANNOUNCED_DOWNLOAD_KEY = 'updates.announced_download';

/** How the owner applies an update on a box where core cannot download releases itself. */
export const MANUAL_UPDATE_HINT = 'sudo /opt/opentruffle/current/deploy/install.sh update';

/**
 * `GET /system/updates` and the other update routes: the shared UpdateInfo with the background
 * download fields (optional in the contract for older cores) always set.
 */
export type UpdateStatus = UpdateInfo &
  Required<
    Pick<UpdateInfo, 'downloading' | 'downloading_version' | 'download_error' | 'can_download' | 'apply_after_download'>
  >;

/** The asset name of a release tarball (deploy/lib/release.sh ot_release_asset_name). */
export const releaseAssetName = (v: string) => `opentruffle-${v}-linux-x64.tar.zst`;

/** Systemd unit that applies a staged release (system appliance or user local desktop). */
export interface UpdateTarget {
  /** Whether to pass `--user` to `systemctl`. */
  user: boolean;
  /** Unit name (e.g. `opentruffle-update.service` or `opentruffle-local-update.service`). */
  unit: string;
}

export interface UpdateTargetOptions {
  platform?: NodeJS.Platform;
  supervisor?: OtConfig['engines']['supervisor'];
  env?: Record<string, string | undefined>;
  homeDir?: string;
  fileExists?: (path: string) => boolean;
}

const UPDATE_UNIT_RE = /^(?:(user|system):)?([A-Za-z0-9@._-]+\.service)$/;

/**
 * Resolve which systemd update unit (if any) can apply a staged release on this box:
 * - `OT_UPDATE_UNIT=user:<unit>` (set by `opentruffle-local.service`) → user unit when present.
 * - `OT_UPDATE_UNIT=[system:]<unit>` → system unit when present.
 * - Otherwise, on Linux with `engines.supervisor = "systemd"`, the appliance's
 *   `opentruffle-update.service` when installed.
 */
export function resolveUpdateTarget(o: UpdateTargetOptions = {}): UpdateTarget | null {
  if ((o.platform ?? process.platform) !== 'linux') return null;
  const env = o.env ?? process.env;
  const exists = o.fileExists ?? existsSync;
  const userUnitDir = join(env.XDG_CONFIG_HOME || join(o.homeDir ?? homedir(), '.config'), 'systemd', 'user');
  const hasSystemUnit = (unit: string) =>
    exists(join('/etc/systemd/system', unit)) || exists(join('/usr/lib/systemd/system', unit));

  const raw = env.OT_UPDATE_UNIT?.trim();
  if (raw) {
    const m = UPDATE_UNIT_RE.exec(raw);
    if (!m) return null;
    const user = m[1] === 'user';
    const unit = m[2]!;
    if (user) return exists(join(userUnitDir, unit)) ? { user: true, unit } : null;
    return hasSystemUnit(unit) ? { user: false, unit } : null;
  }

  if (o.supervisor === 'systemd' && hasSystemUnit('opentruffle-update.service')) {
    return { user: false, unit: 'opentruffle-update.service' };
  }
  return null;
}

interface Stored {
  latest: string | null;
  notes: string | null;
  checked_at: number | null;
}

interface GithubRelease {
  tag_name?: string;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  assets?: { name: string; browser_download_url: string }[];
}

export interface UpdatesDeps {
  dataDir: string;
  version: string;
  config: OtConfig;
  settings: SettingsRepo;
  state: ServerState;
  clock: Clock;
  log: Logger;
  run: CommandRunner;
  fetch?: typeof fetch;
  notifier?: Notifier;
  cards?: () => CardStore | undefined;
  /** GitHub repository `owner/name` (default: resolveUpdateRepo, as the installer resolves it). */
  repo?: string;
  /** Where resolveUpdateRepo looks (tests); default the process environment and opentruffle.toml. */
  repoSource?: Omit<UpdateRepoOptions, 'log'>;
  apiBase?: string;
  /** Download and stage new releases (default: when a systemd update unit is installed). */
  download?: boolean;
  /** Override the systemd update unit (tests); default resolved via `resolveUpdateTarget`. */
  updateTarget?: UpdateTarget | null;
  /** `systemctl` binary (default 'systemctl'). */
  systemctl?: string;
}

/**
 * Release updates (§6.4). Core does the daily check (opt-in, never in air-gap) and the download
 * into `<data>/updates/<v>/` plus `updates/staged`; "apply" starts opentruffle-update.service
 * through polkit, which verifies the minisign signature as root and swaps the release.
 */
export class Updates {
  private readonly fetch: typeof fetch;
  private readonly customFetch: boolean;
  private readonly dir: string;
  /** The download in flight (one at a time, shared by the daily check and the owner's buttons). */
  private inflight: { version: string; done: Promise<void>; controller: AbortController } | null = null;
  /** Single-flight guard for `startDownload()` refresh + stage initiation. */
  private startingDownload: Promise<UpdateStatus> | null = null;
  private downloadError: string | null = null;
  private applyAfterDownload = false;
  /** The GitHub repository releases come from (`owner/name`). */
  readonly repo: string;
  constructor(private readonly d: UpdatesDeps) {
    this.customFetch = d.fetch !== undefined;
    this.fetch = d.fetch ?? globalThis.fetch.bind(globalThis);
    this.dir = join(d.dataDir, 'updates');
    this.repo = d.repo ?? resolveUpdateRepo({ ...d.repoSource, log: d.log });
    if (this.repo !== DEFAULT_GITHUB_REPO) d.log.info('release updates come from a fork', { repo: this.repo });
  }

  /** Abort any active download (called when air-gap is enabled or on shutdown). */
  abortDownload(): void {
    this.applyAfterDownload = false;
    this.inflight?.controller.abort(new UpdateError('airgap', 'updates are off in air-gap mode'));
  }

  /**
   * The setting is the authority (opt-in, §6.4); `[updates] check` in the toml only seeds it at
   * first boot (core.ts).
   */
  enabled(): boolean {
    return this.d.settings.get('update_check') && !this.d.settings.get('airgap');
  }

  private stored(): Stored {
    return this.d.state.get<Stored>('updates') ?? { latest: null, notes: null, checked_at: null };
  }

  private staged(): string | null {
    const f = join(this.dir, 'staged');
    if (!existsSync(f)) return null;
    const v = readFileSync(f, 'utf8').trim();
    return VERSION_RE.test(v) &&
      existsSync(join(this.dir, v, releaseAssetName(v))) &&
      existsSync(join(this.dir, v, `${releaseAssetName(v)}.minisig`))
      ? v
      : null;
  }

  info(): UpdateInfo {
    const s = this.stored();
    const available = s.latest !== null && compareVersions(s.latest, this.d.version) > 0;
    return {
      current: this.d.version,
      latest: s.latest,
      available,
      downloaded: available && this.staged() === s.latest,
      notes: s.notes,
      checked_at: s.checked_at,
      enabled: this.enabled(),
      last_result: this.lastResult(),
    };
  }

  private updateTarget(): UpdateTarget | null {
    if (this.d.updateTarget !== undefined) return this.d.updateTarget;
    if (this.d.download === true) return { user: false, unit: 'opentruffle-update.service' };
    if (this.d.download === false) return null;
    return resolveUpdateTarget({ supervisor: this.d.config.engines.supervisor });
  }

  /** Core downloads and stages releases itself when a systemd update unit is installed. */
  canDownload(): boolean {
    return this.d.download ?? this.updateTarget() !== null;
  }

  /** info() plus the download state (UpdateStatus). */
  status(): UpdateStatus {
    return {
      ...this.info(),
      downloading: this.inflight !== null,
      downloading_version: this.inflight?.version ?? null,
      download_error: this.downloadError,
      can_download: this.canDownload(),
      apply_after_download: this.inflight !== null && this.applyAfterDownload,
    };
  }

  /** Resolves when the download in flight (if any) has finished, successfully or not (tests, CLI wait). */
  async settled(): Promise<void> {
    while (this.inflight) await this.inflight.done.catch(() => {});
  }

  /** `<data>/updates/last-result.json` from the installer's update flow (deploy/lib/update.sh). */
  private lastResult(): UpdateLastResult | null {
    try {
      const r = UpdateLastResult.safeParse(JSON.parse(readFileSync(join(this.dir, 'last-result.json'), 'utf8')));
      return r.success ? r.data : null;
    } catch {
      return null;
    }
  }

  /** Fetch a public `https:` URL with manual redirect validation and air-gap enforcement. */
  private async fetchPublicHttps(
    rawUrl: string,
    o: { headers?: Record<string, string>; signal: AbortSignal },
  ): Promise<Response> {
    let current = (await assertPublicHttpsUrl(rawUrl, !this.customFetch)).href;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (this.d.settings.get('airgap')) throw new UpdateError('airgap', 'updates are off in air-gap mode');
      const res = await this.fetch(current, {
        ...(o.headers ? { headers: o.headers } : {}),
        redirect: 'manual',
        signal: o.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!loc) throw new Error(`redirect from ${current} missing Location header`);
        if (hop === MAX_REDIRECTS) throw new Error(`too many redirects downloading ${rawUrl}`);
        const nextUrl = new URL(loc, current).href;
        current = (await assertPublicHttpsUrl(nextUrl, !this.customFetch)).href;
        continue;
      }
      return res;
    }
    throw new Error(`too many redirects downloading ${rawUrl}`);
  }

  private async latestRelease(): Promise<GithubRelease | null> {
    const base = (this.d.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
    const repo = this.repo;
    const stable = this.d.config.updates.channel === 'stable';
    const url = stable ? `${base}/repos/${repo}/releases/latest` : `${base}/repos/${repo}/releases?per_page=10`;
    const res = await this.fetchPublicHttps(url, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'opentruffle-update-check' },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub releases: HTTP ${res.status}`);
    const text = await readBoundedResponseText(res, MAX_RELEASE_JSON_BYTES);
    const body = JSON.parse(text) as GithubRelease | GithubRelease[];
    if (!Array.isArray(body)) return body;
    const valid = body.filter((r) => !r.draft && r.tag_name && VERSION_RE.test(r.tag_name.replace(/^v/, '')));
    if (valid.length === 0) return body.find((r) => !r.draft) ?? null;
    return valid.reduce((best, r) =>
      compareVersions(r.tag_name!.replace(/^v/, ''), best.tag_name!.replace(/^v/, '')) > 0 ? r : best,
    );
  }

  private async download(url: string, out: string, maxBytes: number, signal: AbortSignal) {
    const res = await this.fetchPublicHttps(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(60 * 60_000)]),
    });
    if (!res.ok || !res.body) throw new Error(`download ${url}: HTTP ${res.status}`);
    const cl = res.headers.get('content-length');
    if (cl !== null) {
      const n = Number(cl);
      if (Number.isFinite(n) && n > maxBytes) {
        await res.body.cancel().catch(() => {});
        throw new Error(`download ${url} exceeds ${maxBytes} bytes`);
      }
    }
    const partial = join(dirname(out), `.${basename(out)}.${randomBytes(6).toString('hex')}.partial`);
    let received = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        received += chunk.byteLength;
        if (received > maxBytes) cb(new Error(`download ${url} exceeds ${maxBytes} bytes`));
        else cb(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(res.body as WebReadableStream),
        cap,
        createWriteStream(partial, { mode: 0o644 }),
        { signal },
      );
      if (this.d.settings.get('airgap')) throw new UpdateError('airgap', 'updates are off in air-gap mode');
      renameSync(partial, out);
    } finally {
      rmSync(partial, { force: true });
    }
  }

  /** Fetch the latest release and record it (`updates` in server_state). */
  private async refresh(): Promise<{ rel: GithubRelease | null; latest: string | null }> {
    const rel = await this.latestRelease();
    const tag = rel?.tag_name?.replace(/^v/, '') ?? null;
    const latest = tag && VERSION_RE.test(tag) ? tag : null;
    this.d.state.set('updates', {
      latest,
      notes: rel?.body ? rel.body.slice(0, MAX_NOTES) : null,
      checked_at: this.d.clock.now(),
    } satisfies Stored);
    return { rel, latest };
  }

  /**
   * Download the release's tarball and signature into `<data>/updates/<v>/` and mark it staged.
   * The owner is told when it starts and when it is ready. Throws when the release has no
   * linux-x64 assets or a download fails.
   */
  private stage(rel: GithubRelease, latest: string): Promise<void> {
    if (this.inflight) {
      if (this.inflight.version === latest) return this.inflight.done;
      return this.inflight.done.catch(() => {}).then(() => this.stage(rel, latest));
    }
    const controller = new AbortController();
    const done = (async () => {
      if (this.d.settings.get('airgap')) throw new UpdateError('airgap', 'updates are off in air-gap mode');
      const asset = rel.assets?.find((a) => a.name === releaseAssetName(latest));
      const sig = rel.assets?.find((a) => a.name === `${releaseAssetName(latest)}.minisig`);
      if (!asset || !sig)
        throw new UpdateError('no_assets', `release ${latest} has no linux-x64 tarball and signature`);
      if (this.d.state.get<string>(ANNOUNCED_DOWNLOAD_KEY) !== latest) {
        this.d.state.set(ANNOUNCED_DOWNLOAD_KEY, latest);
        this.announceDownloading(latest).catch((err) => this.d.log.warn('update announcement failed', { err }));
      }
      const vdir = join(this.dir, latest);
      mkdirSync(vdir, { recursive: true, mode: 0o755 });
      await this.download(
        sig.browser_download_url,
        join(vdir, `${releaseAssetName(latest)}.minisig`),
        MAX_SIG_BYTES,
        controller.signal,
      );
      await this.download(
        asset.browser_download_url,
        join(vdir, releaseAssetName(latest)),
        MAX_TARBALL_BYTES,
        controller.signal,
      );
      if (this.d.settings.get('airgap') || controller.signal.aborted) {
        throw new UpdateError('airgap', 'updates are off in air-gap mode');
      }
      const stagedTmp = join(this.dir, `.staged.${randomBytes(6).toString('hex')}.tmp`);
      try {
        writeFileSync(stagedTmp, `${latest}\n`, { mode: 0o644 });
        renameSync(stagedTmp, join(this.dir, 'staged'));
      } finally {
        rmSync(stagedTmp, { force: true });
      }
      this.d.log.info('update downloaded and staged', { version: latest });
    })();
    const entry = {
      version: latest,
      controller,
      done: done.then(
        () => {
          this.downloadError = null;
        },
        (err: Error) => {
          this.downloadError = err.message;
          this.applyAfterDownload = false;
          this.d.log.warn('update download failed', { version: latest, err: err.message });
          // A release without assets never said it was downloading; a failed download did: replace
          // that Home card, and let the next attempt announce again.
          if (!(err instanceof UpdateError && (err.code === 'no_assets' || err.code === 'airgap'))) {
            this.d.state.delete(ANNOUNCED_DOWNLOAD_KEY);
            this.announceDownloadFailed(latest, err.message);
          } else if (err instanceof UpdateError && err.code === 'airgap') {
            this.d.state.delete(ANNOUNCED_DOWNLOAD_KEY);
          }
          throw err;
        },
      ),
    };
    this.inflight = entry;
    entry.done
      .finally(() => {
        if (this.inflight === entry) this.inflight = null;
      })
      .catch(() => {});
    return entry.done;
  }

  /** Tell the owner about a (version, downloaded) state once, whatever earlier checks did. */
  private announceOnce(info: UpdateInfo) {
    if (!info.latest || !info.available) return;
    const key = `${info.latest}:${info.downloaded}`;
    if (this.d.state.get<string>(ANNOUNCED_KEY) === key) return;
    this.d.state.set(ANNOUNCED_KEY, key);
    this.announce(info).catch((err) => this.d.log.warn('update announcement failed', { err }));
  }

  /**
   * The daily check (JOB_TYPES.updateCheck) and "Check now" (`POST /system/updates/check`,
   * `force`: runs even with automatic checks off, never in air-gap). Downloads and stages a newer
   * release where core can.
   */
  async check(o: { force?: boolean } = {}): Promise<UpdateInfo> {
    if (!o.force && !this.enabled()) return this.info();
    if (this.d.settings.get('airgap')) return this.info();
    const { rel, latest } = await this.refresh();
    const info = this.info();
    if (!info.available || !latest || !rel) return info;
    if (this.canDownload() && this.staged() !== latest) {
      try {
        await this.stage(rel, latest);
      } catch (err) {
        // A release without assets is announced as available (applied with the installer); a
        // failed download throws before anything is announced: the next check retries it.
        if (!(err instanceof UpdateError && err.code === 'no_assets')) throw err;
      }
    }
    const after = this.info();
    this.announceOnce(after);
    return after;
  }

  /**
   * "Check now" (`POST /system/updates/check`, `ot update check`): ask GitHub even with the daily
   * check off (never in air-gap) and answer as soon as the release is recorded. A newer release is
   * downloaded in the background, as "Download" does, so status() shows `downloading` and a
   * failed download lands in `download_error` instead of failing the check.
   */
  async checkNow(): Promise<UpdateStatus> {
    if (this.d.settings.get('airgap')) throw new UpdateError('airgap', 'update checks are off in air-gap mode');
    let found: Awaited<ReturnType<Updates['refresh']>>;
    try {
      found = await this.refresh();
    } catch (err) {
      throw new UpdateError('check_failed', `the release check failed: ${(err as Error).message}`);
    }
    const { rel, latest } = found;
    const info = this.info();
    if (info.available && rel && latest && this.canDownload() && this.staged() !== latest) {
      if (this.inflight?.version !== latest) this.downloadError = null;
      this.followDownload(this.stage(rel, latest));
    } else {
      this.announceOnce(info);
    }
    return this.status();
  }

  /**
   * `POST /system/updates/download` ("Download"), and the first half of "Download and install":
   * start downloading the latest release in the background and answer at once (status() shows
   * the progress). `thenApply` starts the update unit when the download is verified and staged.
   */
  async startDownload(o: { thenApply?: boolean } = {}): Promise<UpdateStatus> {
    if (this.d.settings.get('airgap')) throw new UpdateError('airgap', 'updates are off in air-gap mode');
    if (!this.canDownload())
      throw new UpdateError(
        'download_unsupported',
        `this box does not download releases itself; update it with: ${MANUAL_UPDATE_HINT}`,
      );
    const info = this.info();
    if (!info.available || !info.latest) throw new UpdateError('no_update', 'there is no newer release to download');
    if (info.downloaded) {
      if (o.thenApply) await this.apply();
      return this.status();
    }
    if (o.thenApply) this.applyAfterDownload = true;
    if (this.inflight) {
      this.followDownload(this.inflight.done);
      return this.status();
    }
    // Single-flight across concurrent `startDownload()` calls so only one refresh+stage runs.
    if (this.startingDownload) {
      await this.startingDownload;
      return this.status();
    }
    const p = (async () => {
      // The stored release has no asset URLs: look it up again (a newer one may have appeared).
      let found: Awaited<ReturnType<Updates['refresh']>>;
      try {
        found = await this.refresh();
      } catch (err) {
        this.applyAfterDownload = false;
        throw new UpdateError('check_failed', (err as Error).message);
      }
      if (this.d.settings.get('airgap')) {
        this.applyAfterDownload = false;
        throw new UpdateError('airgap', 'updates are off in air-gap mode');
      }
      const { rel, latest } = found;
      if (!rel || !latest || compareVersions(latest, this.d.version) <= 0) {
        this.applyAfterDownload = false;
        throw new UpdateError('no_update', 'there is no newer release to download');
      }
      this.downloadError = null;
      this.followDownload(this.stage(rel, latest));
      return this.status();
    })();
    this.startingDownload = p;
    try {
      return await p;
    } finally {
      if (this.startingDownload === p) this.startingDownload = null;
    }
  }

  /** After a download: announce it, then start the update unit when "Download and install" asked. */
  private followDownload(done: Promise<void>) {
    done
      .then(async () => {
        if (this.d.settings.get('airgap')) {
          this.applyAfterDownload = false;
          return;
        }
        this.announceOnce(this.info());
        if (!this.applyAfterDownload) return;
        this.applyAfterDownload = false;
        try {
          await this.apply();
        } catch (err) {
          this.downloadError = `the update was downloaded but did not start: ${(err as Error).message}`;
          this.d.log.warn('update apply after download failed', { err: (err as Error).message });
        }
      })
      .catch((err: unknown) => {
        // Recorded by stage() as download_error. A release without assets is still announced as
        // available: it is applied with the installer.
        if (err instanceof UpdateError && err.code === 'no_assets') this.announceOnce(this.info());
      });
  }

  /** Replace the "Downloading" Home card: the download stopped, and the owner can retry it. */
  private announceDownloadFailed(version: string, error: string) {
    const title = `Could not download opentruffle ${version}`;
    const body = 'Retry the download from Settings → System.';
    try {
      this.d.cards?.()?.upsert({
        kind: 'text',
        title,
        body,
        data: { markdown: `**${title}**\n\n${body}\n\n\`${error.slice(0, 300)}\`` },
        actions: [
          { type: 'navigate', id: 'open', label: 'Open Settings', href: '/settings/system#updates', style: 'primary' },
        ],
        priority: 30,
        dedupe_key: 'system-update',
        source_context_ids: [],
      });
    } catch (err) {
      this.d.log.warn('update announcement failed', { err });
    }
  }

  private async announceDownloading(version: string) {
    const title = `Downloading opentruffle ${version}`;
    const body = 'It downloads in the background. You can install it from Settings → System when it is ready.';
    this.d.cards?.()?.upsert({
      kind: 'text',
      title,
      body,
      data: { markdown: `**${title}**\n\n${body}` },
      actions: [],
      priority: 30,
      dedupe_key: 'system-update',
      source_context_ids: [],
    });
    await this.d.notifier?.notify({
      title,
      body,
      urgency: 'low',
      link: '/settings/system',
      tag: 'system-update-download',
    });
  }

  private async announce(info: UpdateInfo) {
    if (!info.latest) return;
    const title = `opentruffle ${info.latest} is ready`;
    const body = info.downloaded ? 'Apply it from Settings → System.' : 'A new release is available.';
    this.d.cards?.()?.upsert({
      kind: 'text',
      title,
      body,
      data: { markdown: `**${title}**\n\n${body}${info.notes ? `\n\n${info.notes.slice(0, 1500)}` : ''}` },
      actions: [],
      priority: 40,
      dedupe_key: 'system-update',
      source_context_ids: [],
    });
    await this.d.notifier?.notify({ title, body, urgency: 'low', link: '/settings/system', tag: 'system-update' });
  }

  /**
   * `POST /system/updates/apply` ("Install and restart" / "Download and install"): hand the
   * staged release to opentruffle-update.service, which verifies it as root, swaps it in and
   * rolls back when the health check fails. A release that is not downloaded yet is downloaded
   * first, in the background (status() shows it), and installed when it is staged.
   */
  async requestApply(): Promise<UpdateStatus> {
    const info = this.info();
    if (info.available && !info.downloaded && this.canDownload() && !this.d.settings.get('airgap'))
      return this.startDownload({ thenApply: true });
    await this.apply();
    return this.status();
  }

  /** Start the update unit for the staged release. */
  async apply(): Promise<UpdateInfo> {
    const info = this.info();
    if (!info.available || !info.downloaded)
      throw new UpdateError(
        'not_staged',
        info.available && !this.canDownload()
          ? `no downloaded update to apply; this box does not download releases itself, update it with: ${MANUAL_UPDATE_HINT}`
          : 'no downloaded update to apply',
      );
    const target = this.updateTarget();
    if (!target)
      throw new UpdateError('apply_failed', `no update service is installed; update it with: ${MANUAL_UPDATE_HINT}`);
    const cmd = this.d.systemctl ?? 'systemctl';
    const args = target.user ? ['--user', 'start', '--no-block', target.unit] : ['start', '--no-block', target.unit];
    const r = await this.d.run(cmd, args, { timeoutMs: 30_000 });
    if (r.code !== 0) throw new UpdateError('apply_failed', commandError(cmd, args, r));
    this.d.log.info('update apply started', { version: info.latest, unit: target.unit, user: target.user });
    return info;
  }
}

export class UpdateError extends Error {
  override name = 'UpdateError';
  constructor(
    readonly code:
      | 'not_staged'
      | 'apply_failed'
      | 'check_failed'
      | 'no_assets'
      | 'no_update'
      | 'download_unsupported'
      | 'airgap',
    message: string,
  ) {
    super(message);
  }
}
