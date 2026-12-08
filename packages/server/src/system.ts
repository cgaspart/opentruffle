import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  type OtConfig,
  type ProfileSupervisor,
  type RemoteStatus,
  RunTrigger,
  type SettingsRepo,
  type SlotState,
  type SqlDb,
  type SystemStatus,
} from '@opentruffle/shared';
import { type CommandRunner, commandError } from './commands.js';

/**
 * The supervisor the server drives: the contract's ProfileSupervisor (Supervisor plus profile
 * switching, shared/interfaces.ts). Kept as an alias for existing imports.
 */
export type ServerSupervisor = ProfileSupervisor;

/** SHA-256 of a PEM (or DER) certificate's DER encoding, lowercase hex: RemoteStatus.lan_ca_sha256. */
export function caFingerprint(cert: Buffer | string): string {
  return createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');
}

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
  readonly systemd: boolean;

  constructor(private readonly d: SystemDeps) {
    this.systemd = d.systemd ?? d.config.engines.supervisor === 'systemd';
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
    this.pendingProfile = profile;
    this.lastProfileError = null;
    const done = this.d.supervisor
      .applyProfile(profile)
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

  /** `POST /system/airgap`: marker, nftables unit, Tailscale down, then verify. */
  async setAirgap(on: boolean, o: { syncOnly?: boolean } = {}): Promise<AirgapVerify> {
    const marker = airgapMarker(this.d.config.data_dir);
    if (!o.syncOnly) {
      if (on) {
        mkdirSync(dirname(marker), { recursive: true });
        writeFileSync(marker, '', { mode: 0o644 });
      } else rmSync(marker, { force: true });
      if (this.systemd) {
        try {
          await this.systemctl(on ? 'start' : 'stop', 'opentruffle-airgap.service');
        } catch (err) {
          // Keep the marker and the unit in step: undo the marker when the unit did not follow.
          if (on) rmSync(marker, { force: true });
          else writeFileSync(marker, '', { mode: 0o644 });
          throw err;
        }
      }
    }
    this.d.settings.set('airgap', on);
    if (on) {
      if (this.d.settings.get('remote').enabled)
        this.d.settings.set('remote', { ...this.d.settings.get('remote'), enabled: false });
      if (this.systemd && !o.syncOnly) {
        const r = await this.d.run('tailscale', ['down'], { timeoutMs: 30_000 });
        if (r.code !== 0 && r.code !== 127)
          this.d.log.warn('tailscale down failed', { detail: commandError('tailscale', ['down'], r) });
      }
    }
    this.d.log.info('air-gap mode changed', { on });
    return this.verifyAirgap();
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

  private remoteUrlCache: string | null = null;

  async remoteStatus(): Promise<RemoteStatus> {
    const remote = this.d.settings.get('remote');
    const lanUrl = this.d.config.lan.enabled ? `https://${this.d.config.lan.hostname}:${this.d.config.lan.port}` : null;
    const r = await this.d.run('tailscale', ['status', '--json'], { timeoutMs: 15_000 });
    const lanCa = this.lanCaSha256();
    if (r.code === 127)
      return {
        on: false,
        tailscale: 'not_installed',
        url: null,
        login_url: null,
        lan_url: lanUrl,
        lan_ca_sha256: lanCa,
      };
    let state: RemoteStatus['tailscale'] = 'stopped';
    let url: string | null = null;
    let loginUrl: string | null = null;
    try {
      const s = JSON.parse(r.stdout) as { BackendState?: string; AuthURL?: string; Self?: { DNSName?: string } };
      if (s.BackendState === 'Running') state = 'running';
      else if (s.BackendState === 'NeedsLogin' || s.BackendState === 'NeedsMachineAuth') state = 'needs_login';
      const dns = s.Self?.DNSName?.replace(/\.$/, '');
      if (dns) url = `https://${dns}`;
      if (s.AuthURL) loginUrl = s.AuthURL;
    } catch {
      if (/logged out|NeedsLogin/i.test(`${r.stdout}${r.stderr}`)) state = 'needs_login';
    }
    this.remoteUrlCache = url;
    return {
      on: remote.enabled && state === 'running',
      tailscale: state,
      url: remote.enabled && state === 'running' ? url : null,
      login_url: loginUrl,
      lan_url: lanUrl,
      lan_ca_sha256: lanCa,
    };
  }

  /** `POST /system/remote`: `tailscale serve --bg --https=443` on, `tailscale serve reset` off. */
  async setRemote(on: boolean, loginServer?: string): Promise<RemoteStatus> {
    if (on && this.d.settings.get('airgap'))
      throw new SystemError(409, 'airgap_on', 'remote access is off in air-gap mode');
    const remote = this.d.settings.get('remote');
    const login = loginServer ?? remote.login_server ?? undefined;
    if (on) {
      let st = await this.remoteStatus();
      if (st.tailscale === 'not_installed')
        throw new SystemError(409, 'tailscale_missing', 'Tailscale is not installed');
      if (st.tailscale !== 'running') {
        // `up --json` returns once there is an auth URL (or the node is up).
        const args = ['up', '--json', '--timeout=20s', ...(login ? [`--login-server=${login}`] : [])];
        const r = await this.d.run('tailscale', args, { timeoutMs: 30_000 });
        let authUrl: string | null = null;
        try {
          authUrl = (JSON.parse(r.stdout) as { AuthURL?: string }).AuthURL ?? null;
        } catch {
          authUrl = /https:\/\/\S+/.exec(`${r.stdout}\n${r.stderr}`)?.[0] ?? null;
        }
        st = await this.remoteStatus();
        if (st.tailscale !== 'running') {
          this.d.settings.set('remote', { enabled: true, login_server: login ?? null });
          return { ...st, on: false, login_url: authUrl ?? st.login_url };
        }
      }
      const target = this.d.serveTarget ?? `http://127.0.0.1:${this.d.config.server.port}`;
      const args = ['serve', '--bg', '--https=443', target];
      const r = await this.d.run('tailscale', args, { timeoutMs: 30_000 });
      if (r.code !== 0) throw new SystemError(502, 'tailscale_failed', commandError('tailscale', args, r));
    } else {
      const r = await this.d.run('tailscale', ['serve', 'reset'], { timeoutMs: 30_000 });
      if (r.code !== 0 && r.code !== 127)
        throw new SystemError(502, 'tailscale_failed', commandError('tailscale', ['serve', 'reset'], r));
    }
    this.d.settings.set('remote', { enabled: on, login_server: login ?? null });
    return this.remoteStatus();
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
