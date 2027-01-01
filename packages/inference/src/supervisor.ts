/**
 * Engine supervisor (§2.1, §2.4, §4.7.1, §9): starts and stops the Quadlet units through
 * `systemctl --user`, writes each engine's launch environment (including OT_LORA_ARGS), waits for
 * health, applies LoRA scales after a core restart, and refuses to load engines beyond the GTT
 * budget (admission control).
 *
 * Launch environment: before every start/restart the supervisor writes
 * `<dataDir>/engines/<unit>.env` (systemd EnvironmentFile syntax):
 *   OT_ENGINE_ARGS  full argv for the engine binary (llama-server units)
 *   OT_LORA_ARGS    the §2.4 LoRA flags (core only; empty until the first promoted adapter)
 *   OT_LORA_SCALES  scales applied once the core is healthy (`<id>:<scale> …`, active = 1.0)
 *   OT_GUFO_*       Gufo model/host/port (ot-gufo)
 * plus any `EngineArgs.env` entries. The Quadlets reference this file with `EnvironmentFile=`.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep } from '@opentruffle/kernel';
import {
  type EngineArgs,
  type EngineHealth,
  type EngineProfile,
  type EngineStatus,
  EngineUnit,
  type InferenceDeps,
  type ModelManifest,
  PORTS,
  type Supervisor,
} from '@opentruffle/shared';
import { createEmbedEngineClient } from './embed.js';
import { joinUrl } from './engine-openai.js';
import { createGufoEngine, type GufoEngine, gufoEnv, WEIGHT_UPDATES_REQUIRE_STANDARD } from './gufo.js';
import {
  type AdapterPaths,
  CONTAINER_PATHS,
  coreEngineArgs,
  createLlamaCppEngine,
  embedEngineArgs,
  initialAdapterScales,
  type LlamaCppEngine,
  loraArgs,
  rerankEngineArgs,
  shellJoin,
  shellSplit,
} from './llamacpp.js';
import {
  coreModelFiles,
  extraKvBytes,
  GUFO_MAX_PACKAGE,
  type GufoPackage,
  gufoModelFiles,
  hardwareMemoryBudgetBytes,
  missingModelFiles,
  PROFILES,
} from './profiles.js';
import { createRerankEngineClient } from './rerank.js';

export type CommandRunner = (
  cmd: string,
  args: string[],
  signal?: AbortSignal,
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Default runner: execFile without a shell; never rejects on a non-zero exit. */
export const execRunner: CommandRunner = (cmd, args, signal) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, ...(signal ? { signal } : {}) },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
            ? ((err as unknown as { code: number }).code as number)
            : err
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stdout ? err.message : '')) });
      },
    );
  });

export class SupervisorError extends Error {
  constructor(
    message: string,
    readonly unit?: EngineUnit,
  ) {
    super(message);
    this.name = 'SupervisorError';
  }
}

/** Raised when starting a unit would exceed the GTT budget (§9 "admission control"). */
export class AdmissionError extends SupervisorError {
  constructor(
    unit: EngineUnit,
    readonly requestedBytes: number,
    readonly activeBytes: number,
    readonly budgetBytes: number,
  ) {
    const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
    super(
      `refusing to start ${unit}: needs ${gb(requestedBytes)} with ${gb(activeBytes)} already admitted (budget ${gb(budgetBytes)})`,
      unit,
    );
    this.name = 'AdmissionError';
  }
}

/** Health and detail probes for an engine unit. */
export interface EngineProbe {
  health(): Promise<EngineHealth>;
  details?(): Promise<Partial<Pick<EngineStatus, 'slots' | 'adapters' | 'tok_s'>>>;
  /** Set LoRA scales (core only). */
  setAdapterScales?(scales: { id: number; scale: number }[]): Promise<void>;
}

export interface SupervisorOptions extends InferenceDeps {
  run?: CommandRunner;
  /** Default: config.data_dir. */
  dataDir?: string;
  /** Where launch env files go (default `<dataDir>/engines`). */
  envDir?: string;
  /** Override probes (default: HTTP probes against the config.engines URLs). */
  probes?: Partial<Record<EngineUnit, EngineProbe>>;
  /** Model manifest (for the core split file name); default: read `<dataDir>/models/manifest.json`. */
  manifest?: () => ModelManifest | null;
  memoryBudgetBytes?: number;
  /** How long start/restart waits for health (default 15 min: loading 52 GB takes a while). */
  healthTimeoutMs?: number;
  healthPollMs?: number;
  /** `systemctl` binary (default 'systemctl'); `--user` is always passed. */
  systemctl?: string;
  /**
   * The profile the engines currently run (default config.profile). The server passes the
   * persisted value so a restart does not write launch env files for the wrong profile.
   */
  initialProfile?: EngineProfile;
  /** Called once applyProfile succeeded, before it resolves (persist the active profile here). */
  onProfileChange?: (profile: EngineProfile) => void | Promise<void>;
  /** Gufo package of the `max` profile (default GUFO_MAX_PACKAGE; must match the registry's). */
  maxPackage?: GufoPackage;
}

export interface SupervisorControl extends Supervisor {
  start(unit: EngineUnit, args?: EngineArgs, o?: { signal?: AbortSignal }): Promise<void>;
  /**
   * Switch to `profile`: check its model files and memory budget first, stop the inference units
   * it does not use, then start (or restart with the new launch env) its units. On failure the
   * new units are stopped and the previous profile's units are brought back before rethrowing.
   */
  applyProfile(profile: EngineProfile): Promise<void>;
  /** The profile the engines run now (what ChatEngine resolution should follow). */
  profile(): EngineProfile;
  /** The launch argv/env that start() would write for a unit. */
  launchEnv(unit: EngineUnit, args?: EngineArgs): Record<string, string>;
  /** Wait until the unit's probe reports ok (throws on timeout, abort or unit failure). */
  waitHealthy(unit: EngineUnit, timeoutMs?: number, signal?: AbortSignal): Promise<void>;
}

const INFERENCE_UNITS: readonly EngineUnit[] = ['ot-llm-core', 'ot-llm-embed', 'ot-llm-rerank', 'ot-gufo'];

/** Raised when a start (or its health wait) was cancelled because a stop of that unit came in. */
export class StartCancelledError extends SupervisorError {
  constructor(unit: EngineUnit) {
    super(`start of ${unit} cancelled: a stop was requested`, unit);
    this.name = 'StartCancelledError';
  }
}

/** HTTP probe for a unit that serves a plain health route (2xx = ok, 503 = loading). */
export function httpHealthProbe(
  url: string,
  o: { fetch?: typeof fetch; clock: { now(): number }; timeoutMs?: number },
): EngineProbe {
  const doFetch = o.fetch ?? fetch;
  return {
    async health() {
      const checked_at = o.clock.now();
      try {
        const res = await doFetch(url, { signal: AbortSignal.timeout(o.timeoutMs ?? 5000) });
        await res.body?.cancel().catch(() => {});
        if (res.ok) return { status: 'ok', checked_at };
        if (res.status === 503) return { status: 'loading', detail: 'HTTP 503', checked_at };
        return { status: 'error', detail: `HTTP ${res.status}`, checked_at };
      } catch (e) {
        return { status: 'down', detail: (e as Error).message, checked_at };
      }
    },
  };
}

/** Parse `systemctl show` KEY=VALUE output. */
export function parseSystemctlShow(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export function mapActiveState(active: string | undefined, load?: string): EngineStatus['state'] {
  if (load === 'not-found') return 'inactive';
  switch (active) {
    case 'active':
    case 'reloading':
    case 'refreshing':
      return 'active';
    case 'activating':
      return 'activating';
    case 'inactive':
    case 'deactivating':
      return 'inactive';
    case 'failed':
      return 'failed';
    default:
      return 'unknown';
  }
}

/** `@1733650000` (seconds) or `@1733650000123456` style unix timestamps → ms. */
export function parseUnixTimestamp(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const m = /^@?(\d+)(?:\.(\d+))?$/.exec(v.trim());
  if (!m) return undefined;
  const secs = Number(m[1]);
  return secs > 0 ? secs * 1000 + (m[2] ? Math.round(Number(`0.${m[2]}`) * 1000) : 0) : undefined;
}

/** `0:1 1:0` ⇄ [{id:0,scale:1},{id:1,scale:0}] (OT_LORA_SCALES). */
export function formatScales(scales: { id: number; scale: number }[]): string {
  return scales.map((s) => `${s.id}:${s.scale}`).join(' ');
}
export function parseScales(text: string): { id: number; scale: number }[] {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => {
      const [id, scale] = p.split(':');
      return { id: Number(id), scale: Number(scale) };
    })
    .filter((s) => Number.isInteger(s.id) && s.id >= 0 && Number.isFinite(s.scale));
}

function readEnvFile(path: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2] as string;
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
    out[m[1] as string] = v;
  }
  return out;
}

function envFileText(env: Record<string, string>): string {
  const lines = Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new SupervisorError(`invalid environment variable name: ${k}`);
      if (/[\n\r]/.test(v)) throw new SupervisorError(`environment value for ${k} contains a newline`);
      // systemd.service(5) EnvironmentFile= double-quoted values treat only \\ and \" as escapes.
      return `${k}="${v.replace(/(["\\])/g, '\\$1')}"`;
    });
  return `# Generated by opentruffle-core (inference supervisor). Do not edit.\n${lines.join('\n')}\n`;
}

function defaultProbes(o: SupervisorOptions): Partial<Record<EngineUnit, EngineProbe>> {
  const base = {
    clock: o.clock,
    log: o.log,
    config: o.config,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    retries: 0,
    requestTimeoutMs: 5_000,
  };
  const chatProbe = (engine: LlamaCppEngine | GufoEngine): EngineProbe => ({
    health: engine.health,
    setAdapterScales: engine.setAdapterScales,
    async details() {
      const [slots, adapters, metrics] = await Promise.allSettled([
        engine.slots(),
        engine.adapters(),
        engine.metrics(),
      ]);
      return {
        ...(slots.status === 'fulfilled' ? { slots: slots.value } : {}),
        ...(adapters.status === 'fulfilled' ? { adapters: adapters.value } : {}),
        ...(metrics.status === 'fulfilled' &&
        (metrics.value.prefill !== undefined || metrics.value.decode !== undefined)
          ? {
              tok_s: {
                ...(metrics.value.prefill !== undefined ? { prefill: metrics.value.prefill } : {}),
                ...(metrics.value.decode !== undefined ? { decode: metrics.value.decode } : {}),
              },
            }
          : {}),
      };
    },
  });
  const core = createLlamaCppEngine({ ...base, baseUrl: o.config.engines.core_url });
  const embed = createEmbedEngineClient({ ...base, baseUrl: o.config.engines.embed_url });
  const rerank = o.config.engines.rerank_url
    ? createRerankEngineClient({ ...base, baseUrl: o.config.engines.rerank_url })
    : undefined;
  const gufo = createGufoEngine({ ...base, baseUrl: o.config.engines.gufo_url });
  return {
    'ot-llm-core': chatProbe(core),
    'ot-llm-embed': { health: embed.health },
    ...(rerank ? { 'ot-llm-rerank': { health: rerank.health } } : {}),
    'ot-gufo': chatProbe(gufo),
    // SearXNG serves its health check on /healthz (it has no /health route).
    'ot-searxng': httpHealthProbe(joinUrl(o.config.engines.searxng_url, '/healthz'), {
      clock: o.clock,
      ...(o.fetch ? { fetch: o.fetch } : {}),
    }),
    // ot-browser has no health route the core can reach: status comes from systemd alone.
  };
}

export function createSupervisorControl(o: SupervisorOptions): SupervisorControl {
  const run = o.run ?? execRunner;
  const systemctl = o.systemctl ?? 'systemctl';
  const dataDir = o.dataDir ?? o.config.data_dir;
  const envDir = o.envDir ?? join(dataDir, 'engines');
  const budget = o.memoryBudgetBytes ?? hardwareMemoryBudgetBytes(o.config.hardware);
  const healthTimeout = o.healthTimeoutMs ?? 15 * 60_000;
  const pollMs = o.healthPollMs ?? 2000;
  const probes = { ...defaultProbes(o), ...o.probes };
  const log = o.log.child({ mod: 'supervisor' });
  const managed = o.config.engines.supervisor === 'systemd';
  const manifest =
    o.manifest ??
    (() => {
      try {
        return JSON.parse(readFileSync(join(dataDir, 'models', 'manifest.json'), 'utf8')) as ModelManifest;
      } catch {
        return null;
      }
    });
  const maxPackage = o.maxPackage ?? GUFO_MAX_PACKAGE;
  /** Adapters set by the last restartCore; undefined → keep what the env file already has. */
  let coreAdapters: AdapterPaths | undefined;
  let currentProfile: EngineProfile = o.initialProfile ?? o.config.profile;
  /**
   * Stops requested per unit and not yet carried out. A start's health wait for such a unit is
   * cancelled at once, so a stop never waits behind a 15-minute health timeout.
   */
  const pendingStops = new Map<EngineUnit, number>();
  const healthWaits = new Map<EngineUnit, Set<AbortController>>();
  const stopRequested = (unit: EngineUnit) => (pendingStops.get(unit) ?? 0) > 0;
  /** Serialise unit operations: concurrent start/stop of the same engine would race. */
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  };

  const svc = (unit: EngineUnit) => `${unit}.service`;

  async function systemctlCmd(args: string[], unit?: EngineUnit, signal?: AbortSignal) {
    const full = ['--user', ...args];
    log.debug('systemctl', { args: full });
    const r = signal ? await run(systemctl, full, signal) : await run(systemctl, full);
    return { ...r, unit };
  }

  async function showUnit(unit: EngineUnit) {
    const r = await systemctlCmd(
      [
        'show',
        svc(unit),
        '--timestamp=unix',
        '-p',
        'ActiveState',
        '-p',
        'SubState',
        '-p',
        'LoadState',
        '-p',
        'ActiveEnterTimestamp',
      ],
      unit,
    );
    if (r.code !== 0) return { ActiveState: 'unknown' } as Record<string, string>;
    return parseSystemctlShow(r.stdout);
  }

  function profileOf(): EngineProfile {
    return currentProfile;
  }

  function memoryOf(unit: EngineUnit, profile: EngineProfile): number {
    const fromProfile = PROFILES[profile].memoryBytes[unit];
    if (fromProfile !== undefined) return fromProfile;
    // Units the profile does not plan for (e.g. ot-llm-core during a turbo profile) use their
    // largest footprint across profiles so admission stays conservative.
    return Math.max(0, ...Object.values(PROFILES).map((p) => p.memoryBytes[unit] ?? 0));
  }

  async function admit(unit: EngineUnit, args?: EngineArgs): Promise<void> {
    const profile = profileOf();
    // A larger core context (the one-off long-context mode, §1.4 L4) needs more KV cache.
    const need =
      memoryOf(unit, profile) +
      ((unit === 'ot-llm-core' || unit === 'ot-gufo') && args?.ctx_total !== undefined
        ? extraKvBytes(args.ctx_total, o.config.engines.ctx_total)
        : 0);
    if (need === 0) return;
    let active = 0;
    for (const u of INFERENCE_UNITS) {
      if (u === unit) continue;
      const show = await showUnit(u);
      const raw = show.ActiveState;
      const st = mapActiveState(raw, show.LoadState);
      // Fail closed on unknown states and count deactivating units while they still hold GPU GTT.
      if (st === 'active' || st === 'activating' || raw === 'deactivating') {
        active += memoryOf(u, profile);
      } else if (st === 'unknown') {
        throw new SupervisorError(`cannot admit ${unit}: unable to query state of ${u}`, unit);
      }
    }
    if (active + need > budget) throw new AdmissionError(unit, need, active, budget);
  }

  function launchEnv(
    unit: EngineUnit,
    args: EngineArgs = {},
    opts?: { resetScales?: boolean },
  ): Record<string, string> {
    const profile = profileOf();
    const extra = args.extra ?? [];
    const env: Record<string, string> = {};
    if (unit === 'ot-llm-core') {
      const files = coreModelFiles(manifest(), profile);
      const previous = readEnvFile(join(envDir, `${unit}.env`));
      const loraList = coreAdapters ? loraArgs(coreAdapters, dataDir) : shellSplit(previous.OT_LORA_ARGS ?? '');
      const loraJoined = shellJoin(loraList);
      // Preserve persisted OT_LORA_SCALES (e.g. updated by an instant rollback) across non-adapter
      // restarts like long-context jobs, unless restartCore explicitly resets them.
      const keepPrevScales =
        !opts?.resetScales && previous.OT_LORA_SCALES !== undefined && previous.OT_LORA_ARGS === loraJoined;
      const scales = keepPrevScales
        ? (previous.OT_LORA_SCALES ?? '')
        : coreAdapters
          ? formatScales(initialAdapterScales(coreAdapters))
          : (previous.OT_LORA_SCALES ?? '');
      env.OT_LORA_ARGS = loraJoined;
      env.OT_LORA_SCALES = scales;
      env.OT_ENGINE_ARGS = shellJoin([
        ...coreEngineArgs({
          modelPath: `${CONTAINER_PATHS.models}/${files.model}`,
          mmprojPath: `${CONTAINER_PATHS.models}/${files.mmproj}`,
          ctxTotal: args.ctx_total ?? o.config.engines.ctx_total,
          parallel: o.config.engines.parallel,
          lora: loraList,
        }),
        ...extra,
      ]);
    } else if (unit === 'ot-llm-embed') {
      env.OT_ENGINE_ARGS = shellJoin([...embedEngineArgs(), ...extra]);
    } else if (unit === 'ot-llm-rerank') {
      env.OT_ENGINE_ARGS = shellJoin([...rerankEngineArgs(), ...extra]);
    } else if (unit === 'ot-gufo') {
      const gufoProfile: EngineProfile = PROFILES[profile].engine === 'gufo' ? profile : 'turbo';
      const files = gufoModelFiles(manifest(), gufoProfile, maxPackage);
      const at = (p: string) => `${CONTAINER_PATHS.models}/${p}`;
      const parallel = o.config.engines.parallel;
      const ctxTotal = args.ctx_total ?? o.config.engines.ctx_total;
      const context = Math.max(1, Math.floor(ctxTotal / parallel));
      const previous = readEnvFile(join(envDir, `${unit}.env`));
      let loraJoined: string | undefined;
      let scales: string | undefined;
      if (gufoProfile === 'turbo') {
        const loraList = coreAdapters ? loraArgs(coreAdapters, dataDir) : shellSplit(previous.OT_GUFO_LORA_ARGS ?? '');
        loraJoined = shellJoin(loraList);
        const keepPrevScales =
          !opts?.resetScales && previous.OT_LORA_SCALES !== undefined && previous.OT_GUFO_LORA_ARGS === loraJoined;
        scales = keepPrevScales
          ? (previous.OT_LORA_SCALES ?? '')
          : coreAdapters
            ? formatScales(initialAdapterScales(coreAdapters))
            : (previous.OT_LORA_SCALES ?? '');
      }
      Object.assign(
        env,
        gufoEnv(gufoProfile, {
          port: PORTS.gufo,
          slots: parallel,
          context,
          modelPath: at(files.model),
          mmprojPath: at(files.mmproj),
          ...(files.draft ? { draftPath: at(files.draft) } : {}),
          ...(loraJoined !== undefined ? { loraArgs: loraJoined } : {}),
        }),
      );
      if (scales !== undefined) env.OT_LORA_SCALES = scales;
      if (extra.length > 0) env.OT_GUFO_EXTRA_ARGS = shellJoin(extra);
    } else if (extra.length > 0) {
      env.OT_EXTRA_ARGS = shellJoin(extra);
    }
    Object.assign(env, args.env ?? {});
    return env;
  }

  function writeFileAtomic(path: string, text: string): void {
    mkdirSync(envDir, { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, text, { mode: 0o640 });
    renameSync(tmp, path);
  }

  function writeLaunchEnv(unit: EngineUnit, args?: EngineArgs, opts?: { resetScales?: boolean }): void {
    writeFileAtomic(join(envDir, `${unit}.env`), envFileText(launchEnv(unit, args, opts)));
  }

  async function waitHealthy(unit: EngineUnit, timeoutMs = healthTimeout, signal?: AbortSignal): Promise<void> {
    const probe = probes[unit];
    if (!probe) return;
    if (stopRequested(unit) || signal?.aborted) throw new StartCancelledError(unit);
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let waits = healthWaits.get(unit);
    if (!waits) {
      waits = new Set();
      healthWaits.set(unit, waits);
    }
    waits.add(ac);
    try {
      const deadline = o.clock.now() + timeoutMs;
      let last: EngineHealth | undefined;
      for (;;) {
        last = await probe.health();
        if (ac.signal.aborted || signal?.aborted) throw new StartCancelledError(unit);
        if (last.status === 'ok') return;
        if (managed) {
          const st = mapActiveState((await showUnit(unit)).ActiveState);
          if (st === 'failed')
            throw new SupervisorError(`${unit} failed while starting (${last.detail ?? last.status})`, unit);
        }
        if (o.clock.now() >= deadline) {
          throw new SupervisorError(
            `${unit} did not become healthy within ${Math.round(timeoutMs / 1000)} s (last: ${last.status}${last.detail ? `, ${last.detail}` : ''})`,
            unit,
          );
        }
        try {
          await sleep(o.clock, pollMs, ac.signal);
        } catch {
          throw new StartCancelledError(unit);
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      waits.delete(ac);
    }
  }

  /** Cancel every pending health wait of `unit` and hold new ones off until the stop ran. */
  function requestStop(unit: EngineUnit): () => void {
    pendingStops.set(unit, (pendingStops.get(unit) ?? 0) + 1);
    for (const ac of healthWaits.get(unit) ?? []) ac.abort();
    return () => {
      const n = (pendingStops.get(unit) ?? 1) - 1;
      if (n > 0) pendingStops.set(unit, n);
      else pendingStops.delete(unit);
    };
  }

  async function startUnit(
    unit: EngineUnit,
    args?: EngineArgs,
    verb: 'start' | 'restart' = 'start',
    opts: { preserveEnv?: boolean; resetScales?: boolean; signal?: AbortSignal } = {},
  ) {
    if (stopRequested(unit) || opts.signal?.aborted) throw new StartCancelledError(unit);
    if (!managed) {
      log.info('engines are managed externally (engines.supervisor = none); waiting for health only', { unit });
      await waitHealthy(unit, healthTimeout, opts.signal);
      return;
    }
    await admit(unit, args);
    if (!opts.preserveEnv) writeLaunchEnv(unit, args, { resetScales: opts.resetScales });
    const r = await systemctlCmd([verb, svc(unit)], unit, opts.signal);
    if (opts.signal?.aborted) throw new StartCancelledError(unit);
    if (r.code !== 0) {
      throw new SupervisorError(`systemctl ${verb} ${svc(unit)} failed (${r.code}): ${r.stderr.trim()}`, unit);
    }
    log.info(`engine ${verb}ed`, { unit });
    await waitHealthy(unit, healthTimeout, opts.signal);
    if (unit === 'ot-llm-core' || unit === 'ot-gufo') {
      // Both llama-server and Gufo load --lora adapters at scale 0 (--lora-init-without-apply): apply the scales.
      const scales = parseScales(readEnvFile(join(envDir, `${unit}.env`)).OT_LORA_SCALES ?? '');
      const probe = probes[unit];
      if (scales.length > 0 && probe?.setAdapterScales) {
        await probe.setAdapterScales(scales);
        log.info('adapter scales applied', { unit, scales });
      }
    }
  }

  async function stopUnit(unit: EngineUnit) {
    if (!managed) {
      log.info('engines are managed externally (engines.supervisor = none); stop ignored', { unit });
      return;
    }
    const r = await systemctlCmd(['stop', svc(unit)], unit);
    // 5 = unit not loaded: stopping a unit that is not installed is a no-op.
    if (r.code !== 0 && r.code !== 5) {
      throw new SupervisorError(`systemctl stop ${svc(unit)} failed (${r.code}): ${r.stderr.trim()}`, unit);
    }
    log.info('engine stopped', { unit });
  }

  async function unitStatus(unit: EngineUnit): Promise<EngineStatus> {
    const probe = probes[unit];
    let state: EngineStatus['state'];
    let since: number | undefined;
    if (managed) {
      const show = await showUnit(unit);
      state = mapActiveState(show.ActiveState, show.LoadState);
      since = parseUnixTimestamp(show.ActiveEnterTimestamp);
    } else {
      state = 'unknown';
    }
    const status: EngineStatus = { unit, state, ...(since !== undefined && state === 'active' ? { since } : {}) };
    if (probe && (state === 'active' || state === 'activating' || !managed)) {
      const health = await probe.health();
      status.health = health;
      if (!managed) state = health.status === 'ok' || health.status === 'loading' ? 'active' : 'inactive';
      status.state = state;
      if (health.status === 'ok' && probe.details) {
        try {
          Object.assign(status, await probe.details());
        } catch (e) {
          log.debug('engine details unavailable', { unit, err: (e as Error).message });
        }
      }
    }
    return status;
  }

  const envPath = (unit: EngineUnit) => join(envDir, `${unit}.env`);

  /**
   * Whether the launch env start() would write differs from the env file the unit runs with. A
   * unit without an env file was started by someone else (installer): it is left running.
   */
  function envChanged(unit: EngineUnit): boolean {
    if (!existsSync(envPath(unit))) return false;
    const current = readEnvFile(envPath(unit));
    const next = launchEnv(unit);
    const keys = new Set([...Object.keys(current), ...Object.keys(next)]);
    for (const k of keys) if (current[k] !== next[k]) return true;
    return false;
  }

  async function unitState(unit: EngineUnit): Promise<{ active: boolean; load?: string }> {
    if (!managed) return { active: (await probes[unit]?.health())?.status === 'ok' };
    const show = await showUnit(unit);
    const st = mapActiveState(show.ActiveState, show.LoadState);
    return { active: st === 'active' || st === 'activating', load: show.LoadState };
  }

  /** Bring `unit` up with the current profile's launch env (restart if it runs with another). */
  async function ensureRunning(unit: EngineUnit, wasActive: boolean): Promise<void> {
    await startUnit(unit, undefined, wasActive && managed && envChanged(unit) ? 'restart' : 'start');
  }

  async function applyProfileLocked(profile: EngineProfile): Promise<void> {
    const spec = PROFILES[profile];
    const prev = currentProfile;
    const before = new Map<EngineUnit, Awaited<ReturnType<typeof unitState>>>();
    for (const u of INFERENCE_UNITS) before.set(u, await unitState(u));
    const targetUnits: EngineUnit[] = [
      ...spec.units,
      ...(spec.optionalUnits ?? []).filter(
        (u) => before.get(u)?.active || (u === 'ot-llm-rerank' && Boolean(o.config.engines.rerank_url)),
      ),
    ];
    if (managed) {
      // Everything that can be known up front is checked before a single unit is touched.
      const missing = missingModelFiles(manifest(), profile, maxPackage);
      if (missing.length > 0) {
        throw new SupervisorError(
          `cannot switch to the ${profile} profile: missing ${missing.join('; ')} (run \`ot models pull --profile ${profile}\`)`,
          spec.chatUnit,
        );
      }
      let total = 0;
      for (const u of targetUnits) {
        const need = PROFILES[profile].memoryBytes[u] ?? 0;
        if (total + need > budget) throw new AdmissionError(u, need, total, budget);
        total += need;
      }
      for (const unit of targetUnits) {
        const load = before.get(unit)?.load;
        if (load !== 'loaded') {
          throw new SupervisorError(
            `cannot switch to the ${profile} profile: ${svc(unit)} is ${load ?? 'unavailable'}. Check the systemd user unit and rerun the engine installer.`,
            unit,
          );
        }
      }
    }
    log.info('applying engine profile', { from: prev, to: profile });

    currentProfile = profile;
    try {
      for (const u of INFERENCE_UNITS) {
        if (targetUnits.includes(u)) continue;
        if (u === 'ot-llm-rerank' && !before.get(u)?.active) continue;
        await stopUnit(u);
      }
      for (const u of targetUnits) await ensureRunning(u, before.get(u)?.active === true);
      await o.onProfileChange?.(profile);
      log.info('engine profile applied', { profile });
    } catch (e) {
      currentProfile = prev;
      const cause = (e as Error).message;
      log.error('engine profile switch failed; rolling back', { from: prev, to: profile, err: cause });
      const problems: string[] = [];
      // Stop what the new profile started, then bring back what ran before with its old env.
      for (const u of targetUnits) {
        if (before.get(u)?.active) continue;
        await stopUnit(u).catch((err: unknown) => problems.push(`stop ${u}: ${(err as Error).message}`));
      }
      for (const u of INFERENCE_UNITS) {
        if (!before.get(u)?.active) continue;
        await ensureRunning(u, true).catch((err: unknown) => problems.push(`start ${u}: ${(err as Error).message}`));
      }
      const state: string[] = [];
      for (const u of INFERENCE_UNITS) {
        state.push(`${u}=${(await unitState(u).catch(() => null))?.active ? 'running' : 'stopped'}`);
      }
      const err = new SupervisorError(
        problems.length === 0
          ? `switching to the ${profile} profile failed (${cause}); rolled back to ${prev} (${state.join(', ')})`
          : `switching to the ${profile} profile failed (${cause}); rollback to ${prev} incomplete: ${problems.join('; ')} (${state.join(', ')})`,
        e instanceof SupervisorError ? e.unit : spec.chatUnit,
      );
      (err as Error & { cause?: unknown }).cause = e;
      throw err;
    }
  }

  async function restartCoreLocked(adapters: AdapterPaths): Promise<void> {
    const profile = profileOf();
    const unit = PROFILES[profile].chatUnit;
    if (!PROFILES[profile].dreamWeights) {
      throw new SupervisorError(`${WEIGHT_UPDATES_REQUIRE_STANDARD} (current profile: ${profile})`, unit);
    }
    // Validate paths before touching the running engine.
    loraArgs(adapters, dataDir);
    const prevAdapters = coreAdapters;
    const path = envPath(unit);
    let prevEnvText: string | null = null;
    try {
      prevEnvText = readFileSync(path, 'utf8');
    } catch {
      prevEnvText = null;
    }
    coreAdapters = { ...adapters };
    try {
      await startUnit(unit, undefined, 'restart', { resetScales: true });
    } catch (e) {
      // Never keep an adapter set the engine failed with: a later plain start, or systemd's
      // Restart=always reading the env file, would load it again.
      coreAdapters = prevAdapters;
      // Admission fails before the env file or unit is touched; don't overwrite or restart.
      if (e instanceof AdmissionError) throw e;
      if (prevEnvText !== null) writeFileAtomic(path, prevEnvText);
      else rmSync(path, { force: true });
      log.error('core restart with new adapters failed; restored the previous adapter set', {
        unit,
        err: (e as Error).message,
      });
      if (managed && !stopRequested(unit)) {
        try {
          await startUnit(unit, undefined, 'restart', { preserveEnv: prevEnvText !== null });
        } catch (e2) {
          const err = new SupervisorError(
            `core restart failed (${(e as Error).message}); restarting with the previous adapters also failed: ${(e2 as Error).message}`,
            unit,
          );
          (err as Error & { cause?: unknown }).cause = e;
          throw err;
        }
      }
      throw e;
    }
  }

  return {
    start: (unit, args, opt) => serial(() => startUnit(EngineUnit.parse(unit), args, 'start', opt)),
    stop: (unit) => {
      const u = EngineUnit.parse(unit);
      // Cancel a start of this unit that is still waiting for health instead of queueing behind it.
      const done = requestStop(u);
      return serial(() => stopUnit(u)).finally(done);
    },
    restartCore: (adapters) => serial(() => restartCoreLocked(adapters)),
    status: () => Promise.all(EngineUnit.options.map((u) => unitStatus(u))),
    applyProfile: (profile) => serial(() => applyProfileLocked(profile)),
    profile: profileOf,
    launchEnv,
    waitHealthy,
  };
}

// ---------------------------------------------------------------------------
// FakeSupervisor (§7.3): records calls for Dream orchestrator tests
// ---------------------------------------------------------------------------

export type FakeSupervisorCall =
  | { op: 'start'; unit: EngineUnit; args?: EngineArgs }
  | { op: 'stop'; unit: EngineUnit }
  | { op: 'restartCore'; adapters: AdapterPaths };

export interface FakeSupervisor extends Supervisor {
  readonly calls: FakeSupervisorCall[];
  /** Units currently "running". */
  readonly running: Set<EngineUnit>;
  /** Make the next call of `op` reject with `error`. */
  failNext(op: FakeSupervisorCall['op'], error: Error): void;
  /** Adapter paths of the last restartCore. */
  adapters(): AdapterPaths;
}

export function createFakeSupervisor(
  o: { running?: EngineUnit[]; clock?: { now(): number }; chatUnit?: 'ot-llm-core' | 'ot-gufo' } = {},
): FakeSupervisor {
  const calls: FakeSupervisorCall[] = [];
  const running = new Set<EngineUnit>(o.running ?? ['ot-llm-core', 'ot-llm-embed']);
  const chatUnit: 'ot-llm-core' | 'ot-gufo' =
    o.chatUnit ?? (running.has('ot-gufo') && !running.has('ot-llm-core') ? 'ot-gufo' : 'ot-llm-core');
  const failures = new Map<FakeSupervisorCall['op'], Error>();
  let adapters: AdapterPaths = {};
  const now = () => o.clock?.now() ?? Date.now();
  const maybeFail = (op: FakeSupervisorCall['op']) => {
    const err = failures.get(op);
    if (err) {
      failures.delete(op);
      throw err;
    }
  };
  return {
    calls,
    running,
    failNext(op, error) {
      failures.set(op, error);
    },
    adapters: () => ({ ...adapters }),
    async start(unit, args) {
      calls.push({ op: 'start', unit, ...(args ? { args } : {}) });
      maybeFail('start');
      running.add(unit);
    },
    async stop(unit) {
      calls.push({ op: 'stop', unit });
      maybeFail('stop');
      running.delete(unit);
    },
    async restartCore(a) {
      calls.push({ op: 'restartCore', adapters: { ...a } });
      maybeFail('restartCore');
      adapters = { ...a };
      running.add(chatUnit);
    },
    async status() {
      const scales = initialAdapterScales(adapters);
      const paths = (['activePath', 'previousPath', 'candidatePath'] as const)
        .map((k) => adapters[k])
        .filter((p): p is string => Boolean(p));
      return EngineUnit.options.map((unit) => ({
        unit,
        state: running.has(unit) ? ('active' as const) : ('inactive' as const),
        ...(running.has(unit) ? { health: { status: 'ok' as const, checked_at: now() } } : {}),
        ...(unit === chatUnit && paths.length > 0
          ? { adapters: paths.map((path, id) => ({ id, path, scale: scales[id]?.scale ?? 0 })) }
          : {}),
      }));
    },
  };
}
