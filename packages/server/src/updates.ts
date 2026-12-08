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

  /** The daily check (JOB_TYPES.updateCheck). Downloads and stages a newer release. */
  async check(o: { force?: boolean } = {}): Promise<UpdateInfo> {
    if (!o.force && !this.enabled()) return this.info();
    if (this.d.settings.get('airgap')) return this.info();
    const rel = await this.latestRelease();
    const now = this.d.clock.now();
    const tag = rel?.tag_name?.replace(/^v/, '') ?? null;
    const latest = tag && VERSION_RE.test(tag) ? tag : null;
    this.d.state.set('updates', {
      latest,
      notes: rel?.body ? rel.body.slice(0, MAX_NOTES) : null,
      checked_at: now,
    } satisfies Stored);
    const info = this.info();
    if (!info.available || !latest || !rel) return info;
    const shouldDownload =
      this.d.download ?? (process.platform === 'linux' && this.d.config.engines.supervisor === 'systemd');
    if (shouldDownload && this.staged() !== latest) {
      const asset = rel.assets?.find((a) => a.name === releaseAssetName(latest));
      const sig = rel.assets?.find((a) => a.name === `${releaseAssetName(latest)}.minisig`);
      if (!asset || !sig) {
        this.d.log.warn('release has no linux-x64 tarball and signature', { version: latest });
      } else {
        const vdir = join(this.dir, latest);
        mkdirSync(vdir, { recursive: true, mode: 0o755 });
        // A failed download throws before anything is announced: the next check retries it and
        // announces then.
        await this.download(sig.browser_download_url, join(vdir, `${releaseAssetName(latest)}.minisig`));
        await this.download(asset.browser_download_url, join(vdir, releaseAssetName(latest)));
        writeFileSync(join(this.dir, 'staged.tmp'), `${latest}\n`, { mode: 0o644 });
        renameSync(join(this.dir, 'staged.tmp'), join(this.dir, 'staged'));
        this.d.log.info('update downloaded and staged', { version: latest });
      }
    }
    const after = this.info();
    // Announce each (version, downloaded) state once, whatever happened on earlier checks.
    const key = `${latest}:${after.downloaded}`;
    if (this.d.state.get<string>(ANNOUNCED_KEY) !== key) {
      this.d.state.set(ANNOUNCED_KEY, key);
      this.announce(after).catch((err) => this.d.log.warn('update announcement failed', { err }));
    }
    return after;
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

  /** `POST /system/updates/apply`: hand the staged release to opentruffle-update.service. */
  async apply(): Promise<UpdateInfo> {
    const info = this.info();
    if (!info.available || !info.downloaded) throw new UpdateError('not_staged', 'no downloaded update to apply');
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
    readonly code: 'not_staged' | 'apply_failed',
    message: string,
  ) {
    super(message);
  }
}
