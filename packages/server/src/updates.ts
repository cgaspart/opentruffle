import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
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

/** Compare `a` and `b` as semver (prerelease < release); NaN-safe. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = '', pre] = v.replace(/^v/, '').split('-', 2) as [string, string | undefined];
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
export const DEFAULT_GITHUB_REPO = 'opentruffle/opentruffle';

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
 * `GET /system/updates` and the other update routes: the contract's UpdateInfo plus the state of
 * the background download (contract gap: UpdateInfo has `downloaded` but no in-progress state;
 * the extra keys are additive, so clients that parse UpdateInfo strictly just drop them).
 */
export type UpdateStatus = UpdateInfo & {
  /** A release download is running (from the daily check, "Download" or "Download and install"). */
  downloading: boolean;
  /** The version being downloaded, while `downloading`. */
  downloading_version: string | null;
  /** The last download failure since core started (cleared by the next successful one). */
  download_error: string | null;
  /** Core downloads releases itself here (an installed box under systemd). */
  can_download: boolean;
  /** "Download and install": the update unit starts as soon as the download is verified and staged. */
  apply_after_download: boolean;
};

/** The asset name of a release tarball (deploy/lib/release.sh ot_release_asset_name). */
export const releaseAssetName = (v: string) => `opentruffle-${v}-linux-x64.tar.zst`;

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
  /** Download and stage new releases (default: on Linux under systemd). */
  download?: boolean;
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
  private readonly dir: string;
  /** The download in flight (one at a time, shared by the daily check and the owner's buttons). */
  private inflight: { version: string; done: Promise<void> } | null = null;
  private downloadError: string | null = null;
  private applyAfterDownload = false;
  /** The GitHub repository releases come from (`owner/name`). */
  readonly repo: string;
  constructor(private readonly d: UpdatesDeps) {
    this.fetch = d.fetch ?? globalThis.fetch.bind(globalThis);
    this.dir = join(d.dataDir, 'updates');
    this.repo = d.repo ?? resolveUpdateRepo({ ...d.repoSource, log: d.log });
    if (this.repo !== DEFAULT_GITHUB_REPO) d.log.info('release updates come from a fork', { repo: this.repo });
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
    return VERSION_RE.test(v) && existsSync(join(this.dir, v, releaseAssetName(v))) ? v : null;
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

  /** Core downloads and stages releases itself (default: on Linux under systemd). */
  canDownload(): boolean {
    return this.d.download ?? (process.platform === 'linux' && this.d.config.engines.supervisor === 'systemd');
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

  private async latestRelease(): Promise<GithubRelease | null> {
    const base = (this.d.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
    const repo = this.repo;
    const stable = this.d.config.updates.channel === 'stable';
    const url = stable ? `${base}/repos/${repo}/releases/latest` : `${base}/repos/${repo}/releases?per_page=10`;
    const res = await this.fetch(url, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'opentruffle-update-check' },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub releases: HTTP ${res.status}`);
    const body = (await res.json()) as GithubRelease | GithubRelease[];
    if (!Array.isArray(body)) return body;
    return body.find((r) => !r.draft) ?? null;
  }

  private async download(url: string, out: string) {
    const res = await this.fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60 * 60_000) });
    if (!res.ok || !res.body) throw new Error(`download ${url}: HTTP ${res.status}`);
    const partial = `${out}.partial`;
    try {
      await pipeline(Readable.fromWeb(res.body as WebReadableStream), createWriteStream(partial, { mode: 0o644 }));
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
   * The owner is told when it starts (Truffle's "notified while downloading") and when it is
   * ready. Throws when the release has no linux-x64 assets or a download fails.
   */
  private stage(rel: GithubRelease, latest: string): Promise<void> {
    if (this.inflight) {
      if (this.inflight.version === latest) return this.inflight.done;
      return this.inflight.done.catch(() => {}).then(() => this.stage(rel, latest));
    }
    const done = (async () => {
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
      await this.download(sig.browser_download_url, join(vdir, `${releaseAssetName(latest)}.minisig`));
      await this.download(asset.browser_download_url, join(vdir, releaseAssetName(latest)));
      writeFileSync(join(this.dir, 'staged.tmp'), `${latest}\n`, { mode: 0o644 });
      renameSync(join(this.dir, 'staged.tmp'), join(this.dir, 'staged'));
      this.d.log.info('update downloaded and staged', { version: latest });
    })();
    const entry = {
      version: latest,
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
          if (!(err instanceof UpdateError && err.code === 'no_assets')) {
            this.d.state.delete(ANNOUNCED_DOWNLOAD_KEY);
            this.announceDownloadFailed(latest, err.message);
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
    // The stored release has no asset URLs: look it up again (a newer one may have appeared).
    let found: Awaited<ReturnType<Updates['refresh']>>;
    try {
      found = await this.refresh();
    } catch (err) {
      this.applyAfterDownload = false;
      throw new UpdateError('check_failed', (err as Error).message);
    }
    const { rel, latest } = found;
    if (!rel || !latest || compareVersions(latest, this.d.version) <= 0) {
      this.applyAfterDownload = false;
      throw new UpdateError('no_update', 'there is no newer release to download');
    }
    this.downloadError = null;
    this.followDownload(this.stage(rel, latest));
    return this.status();
  }

  /** After a download: announce it, then start the update unit when "Download and install" asked. */
  private followDownload(done: Promise<void>) {
    done
      .then(async () => {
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
    const cmd = this.d.systemctl ?? 'systemctl';
    const args = ['start', '--no-block', 'opentruffle-update.service'];
    const r = await this.d.run(cmd, args, { timeoutMs: 30_000 });
    if (r.code !== 0) throw new UpdateError('apply_failed', commandError(cmd, args, r));
    this.d.log.info('update apply started', { version: info.latest });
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
