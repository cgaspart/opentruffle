import { createHash, X509Certificate } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { freemem, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AIRGAP_DISABLED_TOOLS,
  type AirgapVerify,
  type Clock,
  type DreamApi,
  type DreamRunStatus,
  type EngineProfile,
  type EngineStatus,
  type Logger,
  type LogsResponse,
  type LongContextState,
  type OtConfig,
  type ProfileSupervisor,
  type RemoteStatus,
  RunTrigger,
  type SettingsRepo,
  type SlotState,
  type SqlDb,
  type StorageStatus,
  type SystemStatus,
  type TailscaleConnectResult,
  type TailscaleInspection,
} from '@opentruffle/shared';
import { z } from 'zod';
import { type CommandResult, type CommandRunner, commandError } from './commands.js';

/**
 * The supervisor the server drives: the contract's ProfileSupervisor (Supervisor plus profile
 * switching, shared/interfaces.ts). Kept as an alias for existing imports.
 */
export type ServerSupervisor = ProfileSupervisor;

/** SHA-256 of a PEM (or DER) certificate's DER encoding, lowercase hex: RemoteStatus.lan_ca_sha256. */
export function caFingerprint(cert: Buffer | string): string {
  return createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');
}

// Only inspect the parts of ServeConfig that a change to the HTTPS root can affect.
const webHandler = z.object({ Proxy: z.string().optional() });
const serveConfig = z.object({
  TCP: z.record(z.string(), z.object({ HTTPS: z.boolean().optional() })).optional(),
  Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), webHandler) })).optional(),
  AllowFunnel: z.record(z.string(), z.boolean()).optional(),
});

/** Tailscale reports a fresh configuration as null. Unreadable state is never permission to write. */
export function serveRoute(json: string, target: string) {
  let cfg: z.infer<typeof serveConfig>;
  try {
    cfg = serveConfig.parse(JSON.parse(json) ?? {});
  } catch {
    return null;
  }
  const funnel = Object.entries(cfg.AllowFunnel ?? {}).some(([host, on]) => host.endsWith(':443') && on);
  const roots = Object.entries(cfg.Web ?? {})
    .filter(([host]) => host.endsWith(':443'))
    .map(([, web]) => web.Handlers['/'])
    .filter(Boolean);
  const norm = (u: string) => u.replace(/\/+$/, '');
  const https = !cfg.TCP?.['443'] || cfg.TCP['443'].HTTPS === true;
  const ours = https && roots.length === 1 && norm(roots[0]?.Proxy ?? '') === norm(target);
  return { ours, available: https && !funnel && roots.length === 0, funnel };
}

function checkTailscalePermission(r: CommandResult): void {
  if (r.code === 0 || !/sudo tailscale|access denied|permission denied/i.test(r.stderr + r.stdout)) return;
  throw new SystemError(
    502,
    'tailscale_failed',
    'Tailscale access denied. On a Linux desktop, run ./install.sh tailscale from the OpenTruffle checkout as your desktop user, then retry.',
  );
}

const GIB = 1024 ** 3;
/** Free space under the data directory below which the System page warns (`ot doctor` uses the same). */
export const DISK_LOW_BYTES = 50 * GIB;
/** ... and below which it is critical (Dream, backups and model pulls start failing). */
export const DISK_CRITICAL_BYTES = 5 * GIB;

/** `GET /system/storage`: free space on the disk that holds the data directory (shared contract). */
export type { StorageStatus } from '@opentruffle/shared';

export type StatFs = (path: string) => { blocks: number | bigint; bavail: number | bigint; bsize: number | bigint };

export class SystemError extends Error {
  override name = 'SystemError';
  constructor(
    readonly status: 400 | 404 | 409 | 500 | 501 | 502,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** How often core runs `tailscale up` to revive a stopped or signed-out node while the switch is on. */
export const REMOTE_REVIVE_MS = 30_000;
/** How long a sign-in link from `tailscale up` is shown when `tailscale status` has none. */
const LOGIN_URL_TTL_MS = 10 * 60_000;

/** Installer-owned paths (deploy/lib, deploy/systemd). */
export const AIRGAP_STATUS_FILE = '/run/opentruffle-airgap/status.json';
export const airgapMarker = (dataDir: string) => join(dataDir, 'airgap.on');
export const profileRecord = (dataDir: string) => join(dataDir, 'engines', 'profile');

const PROFILES: readonly EngineProfile[] = ['standard', 'lean', 'turbo', 'max'];
export const isProfile = (v: string): v is EngineProfile => (PROFILES as readonly string[]).includes(v);

/** The profile the installer recorded (`<data>/engines/profile`), if valid. */
export function readProfileRecord(dataDir: string): EngineProfile | null {
  try {
    const v = readFileSync(profileRecord(dataDir), 'utf8').trim();
    return isProfile(v) ? v : null;
  } catch {
    return null;
  }
}

export function writeProfileRecord(dataDir: string, profile: EngineProfile) {
  const f = profileRecord(dataDir);
  mkdirSync(dirname(f), { recursive: true });
  // rename is atomic: readers never see a half-written profile.
  writeFileSync(`${f}.tmp`, `${profile}\n`, { mode: 0o644 });
  renameSync(`${f}.tmp`, f);
}

/** What air-gap mode switches off, for the Verify panel (§6.3). */
export const AIRGAP_FEATURES = [
  ...AIRGAP_DISABLED_TOOLS,
  'browser',
  'remote_access',
  'update_check',
  'app_updates',
  'remote_mcp_connectors',
  'internet_cycles',
] as const;

/** Units whose journal `GET /system/logs` may read. */
export const LOG_UNITS = [
  'opentruffle-core',
  'opentruffle-engines',
  'ot-llm-core',
  'ot-llm-embed',
  'ot-llm-rerank',
  'ot-gufo',
  'ot-searxng',
  'ot-browser',
] as const;

export type Connector = (
  host: string,
  port: number,
  timeoutMs: number,
) => Promise<{ connected: boolean; detail: string }>;

/** A TCP connect attempt (the air-gap test connect must fail). */
export const tcpConnect: Connector = (host, port, timeoutMs) =>
  new Promise((resolve) => {
    const sock = connect({ host, port });
    const done = (connected: boolean, detail: string) => {
      clearTimeout(timer);
      sock.destroy();
      resolve({ connected, detail });
    };
    const timer = setTimeout(() => done(false, `timed out after ${timeoutMs} ms`), timeoutMs);
    sock.once('connect', () => done(true, 'connected'));
    sock.once('error', (err: NodeJS.ErrnoException) => done(false, err.code ?? err.message));
  });

export interface SystemDeps {
  db: SqlDb;
  config: OtConfig;
  settings: SettingsRepo;
  clock: Clock;
  log: Logger;
  run: CommandRunner;
  supervisor: ServerSupervisor;
  dream: () => Pick<DreamApi, 'status'> | undefined;
  /** Core runs a one-off long-context job (§1.4 L4) and restarts with its normal context after it. */
  longContextActive?: () => boolean;
  /** `SystemStatus.long_context`: what the long-context mode can do (absent: not reported). */
  longContext?: () => LongContextState | null;
  version: string;
  startedAt: number;
  /** Talk to systemd/polkit units and Tailscale (default: config.engines.supervisor === 'systemd'). */
  systemd?: boolean;
  statusFile?: string;
  connector?: Connector;
  testTarget?: { host: string; port: number };
  /** Core's own recent log lines (used when the journal cannot be read, e.g. dev on macOS). */
  recentLogs?: (tail: number) => string[];
  /** sysfs root for GTT counters (tests). */
  sysfs?: string;
  /** `tailscale serve` target (default the core port on loopback). */
  serveTarget?: string;
  /** Shared engine mutual-exclusion lock (wired to Dream's `orchestrator.exclusive`). */
  engineLock?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  /** Synchronous check for whether another engine owner (Dream doctor, adapter switch, recover) holds the lock. */
  engineBusy?: () => string | null;
  /** Called when air-gap is enabled so active network work (e.g. update downloads) aborts immediately. */
  onAirgapEnable?: () => void;
  /** Disk statistics (tests; default fs.statfsSync). */
  statfs?: StatFs;
}

/** Dream night states during which the night owns the inference engines. */
const DREAM_OWNS_ENGINES: ReadonlySet<DreamRunStatus> = new Set<DreamRunStatus>([
  'generating',
  'training',
  'evaluating',
]);

/**
 * System operations behind §3.4 System: status, engine profile, air-gap, remote access, logs,
 * the LAN CA and factory reset. Every root action goes through the polkit-allowed units; every
 * command runs through the injectable runner.
 */
export class SystemService {
  private profileSwitch: Promise<void> | null = null;
  private pendingProfile: EngineProfile | null = null;
  private lastProfileError: string | null = null;
  /** Serializes `setAirgap` and `setRemote` transitions so concurrent calls never interleave. */
  private networkLock: Promise<void> = Promise.resolve();
  readonly systemd: boolean;

  constructor(private readonly d: SystemDeps) {
    this.systemd = d.systemd ?? d.config.engines.supervisor === 'systemd';
  }

  private withNetworkLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.networkLock;
    let release!: () => void;
    this.networkLock = new Promise<void>((r) => {
      release = r;
    });
    return prev.then(fn).finally(release);
  }

  // ---- status ---------------------------------------------------------------------------------

  private gtt(): { total: number | null; used: number | null } {
    const root = this.d.sysfs ?? '/sys/class/drm';
    try {
      for (const card of readdirSync(root).filter((n) => /^card\d+$/.test(n))) {
        const dev = join(root, card, 'device');
        const t = join(dev, 'mem_info_gtt_total');
        if (!existsSync(t)) continue;
        const total = Number(readFileSync(t, 'utf8').trim());
        const used = Number(readFileSync(join(dev, 'mem_info_gtt_used'), 'utf8').trim());
        if (Number.isFinite(total)) return { total, used: Number.isFinite(used) ? used : null };
      }
    } catch {
      // no DRM sysfs (macOS, containers)
    }
    return { total: null, used: null };
  }

  private latency(): SystemStatus['latency'] {
    const since = this.d.clock.now() - 7 * 24 * 3600_000;
    const rows = this.d.db
      .prepare<{ trigger: string; ms: number }>(
        "SELECT trigger, ended_at - started_at AS ms FROM runs WHERE status = 'ok' AND started_at IS NOT NULL AND ended_at IS NOT NULL AND ended_at >= ? ORDER BY trigger, ms",
      )
      .all(since);
    const by = new Map<string, number[]>();
    for (const r of rows) {
      const list = by.get(r.trigger) ?? [];
      list.push(Math.max(0, r.ms));
      by.set(r.trigger, list);
    }
    const out: SystemStatus['latency'] = {};
    const pct = (s: number[], p: number) =>
      s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] ?? 0;
    for (const [trigger, s] of by) {
      const t = RunTrigger.safeParse(trigger);
      if (!t.success) continue;
      out[t.data] = { p50_ms: pct(s, 50), p90_ms: pct(s, 90), p99_ms: pct(s, 99), n: s.length };
    }
    return out;
  }

  private jobs(): SystemStatus['jobs'] {
    const q = (sql: string, ...args: unknown[]) => this.d.db.prepare<{ n: number }>(sql).get(...args)?.n ?? 0;
    return {
      queued: q("SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued'"),
      running: q("SELECT COUNT(*) AS n FROM jobs WHERE state = 'running'"),
      failed_24h: q(
        "SELECT COUNT(*) AS n FROM jobs WHERE state = 'failed' AND updated_at >= ?",
        this.d.clock.now() - 86_400_000,
      ),
    };
  }

  private slots(engines: EngineStatus[]): SlotState[] {
    const chat =
      engines.find((e) => e.unit === 'ot-llm-core' && e.slots) ?? engines.find((e) => e.unit === 'ot-gufo' && e.slots);
    const running = new Map(
      this.d.db
        .prepare<{ id: string; thread_id: number; slot: number }>(
          "SELECT id, thread_id, slot FROM runs WHERE status = 'running' AND slot IS NOT NULL",
        )
        .all()
        .map((r) => [r.slot, r]),
    );
    return (chat?.slots ?? []).map((s) => {
      const r = running.get(s.id);
      return r ? { ...s, thread_id: r.thread_id, run_id: r.id } : s;
    });
  }

  async status(): Promise<SystemStatus> {
    let engines: EngineStatus[] = [];
    try {
      engines = await this.d.supervisor.status();
    } catch (err) {
      this.d.log.warn('engine status failed', { err });
    }
    const chat = engines.find(
      (e) =>
        e.unit ===
        (this.d.supervisor.profile() === 'turbo' || this.d.supervisor.profile() === 'max' ? 'ot-gufo' : 'ot-llm-core'),
    );
    const gtt = this.gtt();
    const total = totalmem();
    const remote = this.d.settings.get('remote');
    const dream = this.d.dream()?.status();
    let longContext: LongContextState | null = null;
    try {
      longContext = this.d.longContext?.() ?? null;
    } catch (err) {
      this.d.log.warn('long-context state failed', { err });
    }
    return {
      version: this.d.version,
      uptime_s: Math.round((this.d.clock.now() - this.d.startedAt) / 1000),
      profile: this.d.supervisor.profile(),
      engines,
      slots: this.slots(engines),
      tok_s: { prefill: chat?.tok_s?.prefill ?? null, decode: chat?.tok_s?.decode ?? null },
      memory: {
        total_bytes: total,
        used_bytes: total - freemem(),
        gtt_total_bytes: gtt.total,
        gtt_used_bytes: gtt.used,
      },
      dream_mode: dream?.mode ?? this.d.settings.get('dream').mode,
      airgap: this.d.settings.get('airgap'),
      remote: { on: remote.enabled, url: remote.enabled ? this.remoteUrlCache : null },
      latency: this.latency(),
      jobs: this.jobs(),
      ...(longContext ? { long_context: longContext } : {}),
    };
  }

  /** `GET /system/storage`: free space under the data directory. */
  storage(): StorageStatus {
    const path = this.d.config.data_dir;
    let fs: ReturnType<StatFs>;
    try {
      fs = (this.d.statfs ?? statfsSync)(path);
    } catch (err) {
      throw new SystemError(500, 'statfs_failed', `cannot read the disk usage of ${path}: ${(err as Error).message}`);
    }
    const bsize = Number(fs.bsize);
    const total = Number(fs.blocks) * bsize;
    const free = Number(fs.bavail) * bsize;
    return {
      path,
      total_bytes: total,
      free_bytes: free,
      used_bytes: Math.max(0, total - free),
      level: free < DISK_CRITICAL_BYTES ? 'critical' : free < DISK_LOW_BYTES ? 'low' : 'ok',
    };
  }

  // ---- engine profile -------------------------------------------------------------------------

  profile(): EngineProfile {
    return this.pendingProfile ?? this.d.supervisor.profile();
  }

  profileError(): string | null {
    return this.lastProfileError;
  }

  /**
   * `PUT /system/profile` (202): switch in the background. The supervisor checks model files and
   * the memory budget, swaps the engines and rolls back on failure; its onProfileChange persists.
   */
  /** A profile switch is in progress (long-context jobs wait for it). */
  profileSwitching(): boolean {
    return this.profileSwitch !== null;
  }

  setProfile(profile: EngineProfile): { started: boolean; done: Promise<void> } {
    if (this.profileSwitch) throw new SystemError(409, 'profile_switch_running', 'a profile switch is already running');
    if (profile === this.d.supervisor.profile()) return { started: false, done: Promise.resolve() };
    // A night in progress owns the engines (§4.7.1: it stops them for training, then restarts core
    // with the new adapter for the evals): starting another profile's units next to the ROCm
    // trainer breaks the memory budget (§2.6), and the night would restore the wrong profile.
    const night = this.d.dream()?.status().current;
    if (night && DREAM_OWNS_ENGINES.has(night.status)) {
      throw new SystemError(
        409,
        'dreaming',
        `a Dream is ${night.status}; wake it (POST /dreams/wake) or wait for it to finish before switching profile`,
      );
    }
    // A long-context job runs core with its own launch arguments and restores the profile's
    // normal launch when it ends; switching under it would leave the wrong engine running.
    if (this.d.longContextActive?.()) {
      throw new SystemError(
        409,
        'long_context_job',
        'a long-context job is running on the core engine; cancel it or wait for it to finish before switching profile',
      );
    }
    const busy = this.d.engineBusy?.();
    if (busy) {
      throw new SystemError(
        409,
        'engine_busy',
        `the engines are busy (${busy}); wait for it to finish before switching profile`,
      );
    }
    this.pendingProfile = profile;
    this.lastProfileError = null;
    const apply = () => this.d.supervisor.applyProfile(profile);
    const runApply = this.d.engineLock ? this.d.engineLock('an engine profile switch', apply) : apply();
    const done = runApply
      .then(() => this.d.log.info('engine profile switched', { profile }))
      .catch((err: Error) => {
        this.lastProfileError = err.message;
        this.d.log.error('engine profile switch failed', { profile, err });
        throw err;
      })
      .finally(() => {
        this.pendingProfile = null;
        this.profileSwitch = null;
      });
    this.profileSwitch = done.catch(() => {});
    return { started: true, done };
  }

  // ---- air-gap (§6.3) -------------------------------------------------------------------------

  airgapMarkerOn(): boolean {
    return existsSync(airgapMarker(this.d.config.data_dir));
  }

  /** Reconcile `settings.airgap` with the installer's marker (the authority). Returns the state. */
  syncAirgapFromMarker(): boolean {
    const on = this.airgapMarkerOn();
    if (this.d.settings.get('airgap') !== on) {
      this.d.log.info('air-gap setting follows the marker', { on });
      this.d.settings.set('airgap', on);
    }
    if (on && this.d.settings.get('remote').enabled) {
      this.d.settings.set('remote', { ...this.d.settings.get('remote'), enabled: false });
    }
    return on;
  }

  private async systemctl(verb: string, unit: string, o: { noBlock?: boolean } = {}) {
    const args = [verb, ...(o.noBlock ? ['--no-block'] : []), unit];
    const r = await this.d.run('systemctl', args, { timeoutMs: 60_000 });
    if (r.code !== 0) throw new SystemError(502, 'systemctl_failed', commandError('systemctl', args, r));
  }

  /** `POST /system/airgap`: marker, nftables unit, remove the app route and take the appliance offline, then verify. */
  async setAirgap(on: boolean, o: { syncOnly?: boolean } = {}): Promise<AirgapVerify> {
    return this.withNetworkLock(async () => {
      const marker = airgapMarker(this.d.config.data_dir);
      const existed = existsSync(marker);
      if (!o.syncOnly) {
        if (on) {
          mkdirSync(dirname(marker), { recursive: true });
          writeFileSync(marker, '', { mode: 0o644 });
        } else rmSync(marker, { force: true });
        if (this.systemd) {
          try {
            await this.systemctl(on ? 'start' : 'stop', 'opentruffle-airgap.service');
          } catch (err) {
            // Keep the marker and the unit in step: restore the exact prior marker state.
            if (existed) {
              mkdirSync(dirname(marker), { recursive: true });
              writeFileSync(marker, '', { mode: 0o644 });
            } else {
              rmSync(marker, { force: true });
            }
            throw err;
          }
        }
      }
      this.d.settings.set('airgap', on);
      if (on) {
        // Invalidate any in-flight `setRemote`/`ensureServe` and abort active update downloads.
        this.remoteGen++;
        this.pendingLogin = null;
        this.serving = false;
        this.remoteUrlCache = null;
        this.d.onAirgapEnable?.();
        const remote = this.d.settings.get('remote');
        if (remote.enabled) this.d.settings.set('remote', { ...remote, enabled: false });
        await this.serveInflight?.catch(() => false);
        if (!o.syncOnly && (this.systemd || remote.enabled)) {
          await this.removeServe().catch((err) => this.d.log.warn('tailscale serve cleanup failed', { err }));
        }
        if (this.systemd && !o.syncOnly) {
          const r = await this.d.run('tailscale', ['down'], { timeoutMs: 30_000 });
          if (r.code !== 0 && r.code !== 127)
            this.d.log.warn('tailscale down failed', { detail: commandError('tailscale', ['down'], r) });
        }
      }
      this.d.log.info('air-gap mode changed', { on });
      return this.verifyAirgap();
    });
  }

  /** `GET /system/airgap/verify`: nft counters from the status unit, plus a test connect that must fail. */
  async verifyAirgap(): Promise<AirgapVerify> {
    const on = this.d.settings.get('airgap');
    let loaded = false;
    let packets = 0;
    let bytes = 0;
    if (this.systemd) {
      const r = await this.d.run('systemctl', ['start', 'opentruffle-airgap-status.service'], { timeoutMs: 30_000 });
      if (r.code !== 0)
        this.d.log.warn('air-gap status unit failed', { detail: commandError('systemctl', ['start'], r) });
    }
    try {
      const s = JSON.parse(readFileSync(this.d.statusFile ?? AIRGAP_STATUS_FILE, 'utf8')) as {
        loaded?: boolean;
        packets?: number;
        bytes?: number;
      };
      loaded = s.loaded === true;
      packets = Number.isInteger(s.packets) ? (s.packets as number) : 0;
      bytes = Number.isInteger(s.bytes) ? (s.bytes as number) : 0;
    } catch {
      // status unit not installed (dev)
    }
    const target = this.d.testTarget ?? { host: '1.1.1.1', port: 443 };
    const t = await (this.d.connector ?? tcpConnect)(target.host, target.port, 3000);
    return {
      on,
      nft_loaded: loaded,
      drop_packets: packets,
      drop_bytes: bytes,
      test_connect: { target: `${target.host}:${target.port}`, blocked: !t.connected, detail: t.detail },
      disabled_features: on ? [...AIRGAP_FEATURES] : [],
    };
  }

  // ---- remote access (§6.2) -------------------------------------------------------------------

  /** The served ts.net address, for status() (null until `tailscale serve` is in place). */
  private remoteUrlCache: string | null = null;
  /** `tailscale serve` is known to proxy the tailnet's :443 to core (reset when the node stops). */
  private serving = false;
  private removingServe = false;
  private serveInflight: Promise<boolean> | null = null;
  private lastServeError: string | null = null;
  private remoteTimer: ReturnType<typeof setInterval> | null = null;
  /** Bumped when the owner turns remote access off: a serve started before it discards itself. */
  private remoteGen = 0;
  /** The last `tailscale up` core ran (setRemote or a revive), for the revive rate limit. */
  private lastUpAt: number | null = null;
  private upInflight: Promise<void> | null = null;
  /** The sign-in link the last `tailscale up` printed (status --json may not carry it). */
  private pendingLogin: { url: string; at: number } | null = null;

  private serveTarget(): string {
    return this.d.serveTarget ?? `http://127.0.0.1:${this.d.config.server.port}`;
  }

  /**
   * Make sure the tailnet's HTTPS :443 proxies to core. Checks `tailscale serve status --json`
   * first (so a restart does not rewrite a config that is already right) and runs
   * `tailscale serve --bg --https=443 <core>` when it is missing. One attempt at a time.
   */
  private ensureServe(): Promise<boolean> {
    if (this.removingServe) return Promise.resolve(false);
    if (this.serving) return Promise.resolve(true);
    this.serveInflight ??= this.applyServe(this.remoteGen).finally(() => {
      this.serveInflight = null;
    });
    return this.serveInflight;
  }

  /** The owner still wants remote access, and nobody turned it off since `gen`. */
  private remoteWanted(gen: number): boolean {
    return gen === this.remoteGen && this.d.settings.get('remote').enabled && !this.d.settings.get('airgap');
  }

  private async runServe(...params: string[]) {
    const args = ['serve', ...params];
    const status = params[0] === 'status';
    const r = await this.d.run('tailscale', args, { timeoutMs: status ? 15_000 : 30_000 });
    if (status && r.code === 127) return null;
    checkTailscalePermission(r);
    if (r.code !== 0) throw new SystemError(502, 'tailscale_failed', commandError('tailscale', args, r));
    return r.stdout;
  }

  private async readServeRoute() {
    const json = await this.runServe('status', '--json');
    if (json === null) return null;
    const route = serveRoute(json, this.serveTarget());
    if (!route) throw new SystemError(502, 'tailscale_failed', 'Could not read Tailscale Serve configuration.');
    return route;
  }

  private async removeServe(): Promise<void> {
    if (!(await this.readServeRoute())?.ours) return;
    // Without an explicit path, `off` can remove every handler on this port.
    await this.runServe('--https=443', '--set-path=/', 'off');
  }

  private async applyServe(gen: number): Promise<boolean> {
    const target = this.serveTarget();
    try {
      const route = await this.readServeRoute();
      if (!this.remoteWanted(gen)) return false;
      if (!route) throw new Error('Tailscale is not installed');
      if (route.funnel)
        throw new Error('Tailscale Funnel makes port 443 public. Turn off Funnel before enabling private access.');
      if (!route.ours) {
        if (!route.available) throw new Error('Another service uses the Tailscale HTTPS root on port 443.');
        await this.runServe('--bg', '--https=443', target);
        // Both off paths wait for this call before checking and removing the route.
        if (!this.remoteWanted(gen)) return false;
      }
    } catch (err) {
      this.lastServeError = err instanceof Error ? err.message : String(err);
      this.d.log.warn('tailscale serve failed', { detail: this.lastServeError });
      return false;
    }
    this.d.log.info('remote access is served on the tailnet', { target });
    this.serving = true;
    this.lastServeError = null;
    return true;
  }

  /**
   * The switch is on but the node is stopped (`tailscale down`, tailscaled started with
   * WantRunning=false) or needs a sign-in without a link (an expired node key): run
   * `tailscale up` in the background, at most once per REMOTE_REVIVE_MS, to bring the node back
   * or get a fresh sign-in link. The next status read shows the outcome.
   */
  private reviveRemote(): void {
    const now = this.d.clock.now();
    if (this.upInflight || (this.lastUpAt !== null && now - this.lastUpAt < REMOTE_REVIVE_MS)) return;
    this.lastUpAt = now;
    const gen = this.remoteGen;
    const login = this.d.settings.get('remote').login_server ?? undefined;
    this.upInflight = this.tailscaleUp(login)
      .then((authUrl) => {
        if (authUrl && gen === this.remoteGen) this.pendingLogin = { url: authUrl, at: this.d.clock.now() };
      })
      .catch((err) => this.d.log.warn('tailscale up failed', { err }))
      .finally(() => {
        this.upInflight = null;
      });
  }

  /** `tailscale up --json`: returns once there is an auth URL (or the node is up); that URL. */
  private async tailscaleUp(login: string | undefined): Promise<string | null> {
    this.lastUpAt = this.d.clock.now();
    const args = ['up', '--json', '--timeout=20s', ...(login ? [`--login-server=${login}`] : [])];
    const r = await this.d.run('tailscale', args, { timeoutMs: 30_000 });
    checkTailscalePermission(r);
    if (r.code !== 0 && r.code !== 127)
      this.d.log.warn('tailscale up failed', { detail: commandError('tailscale', args, r) });
    try {
      return (JSON.parse(r.stdout) as { AuthURL?: string }).AuthURL || null;
    } catch {
      // Avoid matching documentation links in stderr (e.g. `https://tailscale.com/kb/...`).
      const m = /(?:authenticate|visit|login)[^\n]*?(https:\/\/[^\s"'<>]+)/i.exec(`${r.stdout}\n${r.stderr}`);
      if (m?.[1]) return m[1];
      const fromStdout = /https:\/\/[^\s"'<>]+/.exec(r.stdout)?.[0];
      return fromStdout && !/^https:\/\/tailscale\.com\/kb\//i.test(fromStdout) ? fromStdout : null;
    }
  }

  /** The sign-in link from the last `tailscale up`, while it is fresh. */
  private pendingLoginUrl(): string | null {
    const p = this.pendingLogin;
    return p && this.d.clock.now() - p.at < LOGIN_URL_TTL_MS ? p.url : null;
  }

  /**
   * `GET /system/remote`. `on` is the owner's switch (always off in air-gap); `url` is set only
   * once the node runs and `tailscale serve` proxies to core. When the node comes up after a
   * sign-in that finished elsewhere (the login link on a phone, `tailscale up`), the serve config
   * is put in place here, so the address shown is one that answers.
   */
  async remoteStatus(): Promise<RemoteStatus> {
    const remote = this.d.settings.get('remote');
    const wanted = remote.enabled && !this.d.settings.get('airgap');
    const lanUrl = this.d.config.lan.enabled ? `https://${this.d.config.lan.hostname}:${this.d.config.lan.port}` : null;
    const r = await this.d.run('tailscale', ['status', '--json'], { timeoutMs: 15_000 });
    const lanCa = this.lanCaSha256();
    if (r.code === 127) {
      this.serving = false;
      this.remoteUrlCache = null;
      return {
        on: wanted,
        tailscale: 'not_installed',
        url: null,
        login_url: null,
        lan_url: lanUrl,
        lan_ca_sha256: lanCa,
      };
    }
    let state: RemoteStatus['tailscale'] = 'stopped';
    let dnsUrl: string | null = null;
    let loginUrl: string | null = null;
    try {
      const s = JSON.parse(r.stdout) as { BackendState?: string; AuthURL?: string; Self?: { DNSName?: string } };
      if (s.BackendState === 'Running') state = 'running';
      else if (s.BackendState === 'NeedsLogin' || s.BackendState === 'NeedsMachineAuth') state = 'needs_login';
      const dns = s.Self?.DNSName?.replace(/\.$/, '');
      if (dns) dnsUrl = `https://${dns}`;
      if (s.AuthURL) loginUrl = s.AuthURL;
    } catch {
      if (/logged out|NeedsLogin/i.test(`${r.stdout}${r.stderr}`)) state = 'needs_login';
    }
    if (state !== 'running') this.serving = false;
    if (state === 'running') this.pendingLogin = null;
    else loginUrl ??= this.pendingLoginUrl();
    if (wanted && (state === 'stopped' || (state === 'needs_login' && !loginUrl))) this.reviveRemote();
    let url: string | null = null;
    if (wanted && state === 'running' && dnsUrl && (await this.ensureServe())) url = dnsUrl;
    this.remoteUrlCache = url;
    return {
      on: wanted,
      tailscale: state,
      url,
      login_url: state === 'running' ? null : loginUrl,
      lan_url: lanUrl,
      lan_ca_sha256: lanCa,
    };
  }

  /**
   * `POST /system/remote`: on runs `tailscale up` when the node is not signed in, then
   * `tailscale serve --bg --https=443` once it runs; off removes only the matching HTTPS root.
   * Passing `loginServer: null` explicitly clears a saved Headscale server URL.
   */
  async setRemote(on: boolean, loginServer?: string | null): Promise<RemoteStatus> {
    return this.withNetworkLock(async () => {
      if (on && this.d.settings.get('airgap'))
        throw new SystemError(409, 'airgap_on', 'remote access is off in air-gap mode');
      const before = this.d.settings.get('remote');
      let nextLogin: string | null;
      if (loginServer === null) {
        nextLogin = null;
      } else if (loginServer !== undefined) {
        const trimmed = loginServer.trim();
        let parsed: URL;
        try {
          parsed = new URL(trimmed);
        } catch {
          throw new SystemError(400, 'invalid_login_server', 'login_server must be an http(s) URL');
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          throw new SystemError(400, 'invalid_login_server', 'login_server must use http:// or https://');
        }
        nextLogin = trimmed;
      } else {
        nextLogin = before.login_server;
      }
      const login = nextLogin ?? undefined;
      if (!on) {
        // Block new status polls from recreating the route while removal is in progress.
        this.remoteGen++;
        this.pendingLogin = null;
        this.removingServe = true;
        try {
          await this.serveInflight?.catch(() => false);
          await this.removeServe();
        } finally {
          this.removingServe = false;
        }
        this.serving = false;
        this.remoteUrlCache = null;
        this.d.settings.set('remote', { enabled: false, login_server: nextLogin });
        return this.remoteStatus();
      }
      const gen = this.remoteGen;
      const first = await this.d.run('tailscale', ['status', '--json'], { timeoutMs: 15_000 });
      if (first.code === 127) throw new SystemError(409, 'tailscale_missing', 'Tailscale is not installed');
      let running = false;
      try {
        running = (JSON.parse(first.stdout) as { BackendState?: string }).BackendState === 'Running';
      } catch {
        // unparsable status: bring the node up
      }
      let authUrl: string | null = null;
      if (!running) {
        await this.upInflight;
        if (gen !== this.remoteGen || this.d.settings.get('airgap')) {
          throw new SystemError(409, 'airgap_on', 'remote access is off in air-gap mode');
        }
        authUrl = await this.tailscaleUp(login);
        if (gen === this.remoteGen && !this.d.settings.get('airgap')) {
          this.pendingLogin = authUrl ? { url: authUrl, at: this.d.clock.now() } : null;
        }
      }
      if (gen !== this.remoteGen || this.d.settings.get('airgap')) {
        throw new SystemError(409, 'airgap_on', 'remote access is off in air-gap mode');
      }
      // Saved before the sign-in finishes: remoteStatus (polled by Settings) and the background
      // reconcile put `tailscale serve` in place as soon as the node runs.
      this.d.settings.set('remote', { enabled: true, login_server: nextLogin });
      this.serving = false;
      const st = await this.remoteStatus();
      if (st.tailscale !== 'running') return { ...st, login_url: authUrl ?? st.login_url };
      if (!st.url) {
        this.d.settings.set('remote', before);
        throw new SystemError(502, 'tailscale_failed', this.lastServeError ?? 'tailscale serve did not start');
      }
      return st;
    });
  }

  /**
   * Bring the tailnet serve config in line with the switch (at core start, then on an interval
   * while remote access is on but not served yet): covers a sign-in that finished after
   * `POST /system/remote` answered, and a reboot. True when the address is served.
   */
  async reconcileRemote(): Promise<boolean> {
    if (!this.d.settings.get('remote').enabled || this.d.settings.get('airgap')) return false;
    return (await this.remoteStatus()).url !== null;
  }

  /** Run reconcileRemote now and every `intervalMs` while remote access is on and not served. */
  watchRemote(intervalMs = 30_000): void {
    if (this.remoteTimer) return;
    const tick = () => {
      if (this.serving || this.serveInflight || !this.d.settings.get('remote').enabled) return;
      this.reconcileRemote().catch((err) => this.d.log.warn('remote access reconcile failed', { err }));
    };
    tick();
    this.remoteTimer = setInterval(tick, intervalMs);
    this.remoteTimer.unref?.();
  }

  // ---- Server-task Tailscale primitives (connection-only split from Serve) --------------------

  /**
   * Read-only inspection of Tailscale installation, daemon, connection state and Serve routes.
   * Never mutates system or Serve state.
   */
  async inspectTailscale(): Promise<TailscaleInspection> {
    const r = await this.d.run('tailscale', ['status', '--json'], { timeoutMs: 15_000 });
    if (r.code === 127) {
      return {
        installed: false,
        daemon_running: false,
        backend_state: 'not_installed',
        dns_name: null,
        tailscale_ips: [],
        login_url: null,
        serve_configured: false,
        serve_ours: false,
        serve_funnel: false,
        serve_conflict: false,
        existing_serve_routes: [],
      };
    }
    let backend: TailscaleInspection['backend_state'] = 'stopped';
    let dnsName: string | null = null;
    let tailscaleIps: string[] = [];
    let loginUrl: string | null = null;
    let daemonRunning = true;
    try {
      const s = JSON.parse(r.stdout) as {
        BackendState?: string;
        AuthURL?: string;
        TailscaleIPs?: string[];
        Self?: { DNSName?: string; TailscaleIPs?: string[] };
      };
      if (s.BackendState === 'Running') backend = 'running';
      else if (s.BackendState === 'NeedsLogin' || s.BackendState === 'NeedsMachineAuth') backend = 'needs_login';
      else if (s.BackendState === 'Stopped' || s.BackendState === 'NoState') backend = 'stopped';
      const dns = s.Self?.DNSName?.replace(/\.$/, '');
      if (dns) dnsName = dns;
      const ips = s.TailscaleIPs ?? s.Self?.TailscaleIPs ?? [];
      if (Array.isArray(ips)) tailscaleIps = ips.filter((x): x is string => typeof x === 'string');
      if (s.AuthURL) loginUrl = s.AuthURL;
    } catch {
      if (/failed to connect to local tailscaled|not running/i.test(`${r.stdout}${r.stderr}`)) {
        daemonRunning = false;
      } else if (/logged out|NeedsLogin/i.test(`${r.stdout}${r.stderr}`)) {
        backend = 'needs_login';
      }
    }
    if (backend !== 'running') loginUrl ??= this.pendingLoginUrl();

    let serveConfigured = false;
    let serveOurs = false;
    let serveFunnel = false;
    let serveConflict = false;
    const existingServeRoutes: string[] = [];
    try {
      const sr = await this.d.run('tailscale', ['serve', 'status', '--json'], { timeoutMs: 15_000 });
      if (sr.code === 0 && sr.stdout.trim()) {
        const parsed = serveRoute(sr.stdout, this.serveTarget());
        if (parsed) {
          serveOurs = parsed.ours;
          serveFunnel = parsed.funnel;
          serveConflict = !parsed.ours && !parsed.available;
          serveConfigured = parsed.ours || !parsed.available || parsed.funnel;
        }
        try {
          const raw = JSON.parse(sr.stdout) as { Web?: Record<string, { Handlers?: Record<string, unknown> }> };
          for (const [hostPort, cfg] of Object.entries(raw.Web ?? {})) {
            for (const path of Object.keys(cfg?.Handlers ?? {})) {
              existingServeRoutes.push(`${hostPort}${path}`);
            }
          }
        } catch {
          // ignore unparseable route listing
        }
      }
    } catch {
      // serve status optional during inspection
    }

    return {
      installed: true,
      daemon_running: daemonRunning,
      backend_state: backend,
      dns_name: dnsName,
      tailscale_ips: tailscaleIps,
      login_url: backend === 'running' ? null : loginUrl,
      serve_configured: serveConfigured,
      serve_ours: serveOurs,
      serve_funnel: serveFunnel,
      serve_conflict: serveConflict,
      existing_serve_routes: existingServeRoutes,
    };
  }

  /** Install Tailscale via the narrow polkit helper unit (never grants a general root shell). */
  async installTailscale(): Promise<{ ok: boolean; detail: string }> {
    if (this.d.settings.get('airgap')) {
      throw new SystemError(409, 'airgap_on', 'cannot install Tailscale while air-gap mode is on');
    }
    const r = await this.d.run('systemctl', ['start', 'opentruffle-tailscale-setup.service'], {
      timeoutMs: 10 * 60_000,
    });
    if (r.code !== 0) {
      return { ok: false, detail: commandError('systemctl', ['start', 'opentruffle-tailscale-setup.service'], r) };
    }
    return { ok: true, detail: 'Installed Tailscale and enabled tailscaled.' };
  }

  /**
   * Connection-only Tailscale join (`tailscale up`): does NOT configure `tailscale serve` and
   * does NOT flip `settings.remote.enabled`. Preserves existing Serve routes and operator settings.
   */
  async connectTailscale(loginServer?: string | null): Promise<TailscaleConnectResult> {
    return this.withNetworkLock(async () => {
      if (this.d.settings.get('airgap')) {
        throw new SystemError(409, 'airgap_on', 'Tailscale is off in air-gap mode');
      }
      const before = await this.inspectTailscale();
      if (!before.installed) {
        throw new SystemError(409, 'tailscale_missing', 'Tailscale is not installed');
      }
      if (before.backend_state === 'running') {
        return {
          state: 'running',
          dns_name: before.dns_name,
          tailscale_ips: before.tailscale_ips,
          login_url: null,
        };
      }
      const login = loginServer?.trim() || undefined;
      const authUrl = await this.tailscaleUp(login);
      if (authUrl) this.pendingLogin = { url: authUrl, at: this.d.clock.now() };
      const after = await this.inspectTailscale();
      return {
        state:
          after.backend_state === 'running'
            ? 'running'
            : after.backend_state === 'needs_login' || authUrl
              ? 'needs_login'
              : 'stopped',
        dns_name: after.dns_name,
        tailscale_ips: after.tailscale_ips,
        login_url: after.backend_state === 'running' ? null : (authUrl ?? after.login_url),
      };
    });
  }

  /** Enable Tailscale Serve for OpenTruffle (separate opt-in step from joining Tailscale). */
  async enableTailscaleServe(loginServer?: string | null): Promise<{ url: string | null; detail: string }> {
    const st = await this.setRemote(true, loginServer);
    return {
      url: st.url,
      detail: st.url ? `OpenTruffle is reachable on your tailnet at ${st.url}` : `Tailscale state: ${st.tailscale}`,
    };
  }

  async snapshotTailscaleServe(): Promise<string | null> {
    const r = await this.d.run('tailscale', ['serve', 'status', '--json'], { timeoutMs: 15_000 });
    return r.code === 0 ? r.stdout : null;
  }

  async restoreTailscaleServe(snapshot: string | null): Promise<void> {
    if (snapshot === null) return;
    // Remove only our HTTPS root if it was not present in the previous snapshot.
    const prev = serveRoute(snapshot, this.serveTarget());
    if (!prev?.ours) {
      await this.removeServe().catch(() => {});
      const remote = this.d.settings.get('remote');
      if (remote.enabled) this.d.settings.set('remote', { ...remote, enabled: false });
    }
  }

  unwatchRemote(): void {
    if (this.remoteTimer) clearInterval(this.remoteTimer);
    this.remoteTimer = null;
  }

  // ---- logs, LAN CA, reset --------------------------------------------------------------------

  async logs(tail: number, unit = 'opentruffle-core'): Promise<LogsResponse> {
    const name = unit.replace(/\.service$/, '');
    if (!(LOG_UNITS as readonly string[]).includes(name))
      throw new SystemError(400, 'unknown_unit', `no logs for ${unit}`);
    const args = ['--user', '-u', `${name}.service`, '-n', String(tail), '--no-pager', '-o', 'short-iso'];
    const r = await this.d.run('journalctl', args, { timeoutMs: 15_000 });
    if (r.code === 0) {
      const lines = r.stdout.split('\n').filter((l) => l && !l.startsWith('-- '));
      return { unit: name, lines: lines.slice(-tail) };
    }
    if (name === 'opentruffle-core' && this.d.recentLogs) return { unit: name, lines: this.d.recentLogs(tail) };
    throw new SystemError(r.code === 127 ? 501 : 502, 'journal_unavailable', commandError('journalctl', args, r));
  }

  /** The LAN CA (next to the server certificate, /etc/opentruffle/tls/ca.crt). */
  lanCaPath(): string {
    const certDir = this.d.config.lan.cert_file ? dirname(this.d.config.lan.cert_file) : '/etc/opentruffle/tls';
    return join(certDir, 'ca.crt');
  }

  /** SHA-256 of the LAN CA certificate's DER (lowercase hex), null without a readable one. */
  lanCaSha256(): string | null {
    try {
      return caFingerprint(readFileSync(this.lanCaPath()));
    } catch {
      return null;
    }
  }

  /** `POST /system/factory-reset` (202): the reset unit stops core, wipes data and restarts onboarding. */
  async factoryReset(keepModels: boolean): Promise<void> {
    if (!this.systemd) throw new SystemError(501, 'unsupported', 'factory reset needs the installed system units');
    await this.systemctl(
      'start',
      keepModels ? 'opentruffle-reset@keep-models.service' : 'opentruffle-reset@all.service',
      {
        noBlock: true,
      },
    );
    this.d.log.warn('factory reset started', { keep_models: keepModels });
  }
}
