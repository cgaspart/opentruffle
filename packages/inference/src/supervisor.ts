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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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
import { createOpenAICompatClient } from './engine-openai.js';
import { gufoEnv, WEIGHT_UPDATES_REQUIRE_STANDARD } from './gufo.js';
import {
  type AdapterPaths,
  CONTAINER_PATHS,
  coreEngineArgs,
  createLlamaCppEngine,
  embedEngineArgs,
  initialAdapterScales,
  type LlamaCppEngine,
  loraArgs,
  shellJoin,
  shellSplit,
} from './llamacpp.js';
import { coreModelFiles, GTT_BUDGET_BYTES, PROFILES } from './profiles.js';

export type CommandRunner = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Default runner: execFile without a shell; never rejects on a non-zero exit. */
export const execRunner: CommandRunner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code =
        err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
          ? ((err as unknown as { code: number }).code as number)
          : err
            ? 1
            : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stdout ? err.message : '')) });
    });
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
}

export interface SupervisorControl extends Supervisor {
  /** Start the units of `profile` and stop the inference units it does not use. */
  applyProfile(profile: EngineProfile): Promise<void>;
  /** The launch argv/env that start() would write for a unit. */
  launchEnv(unit: EngineUnit, args?: EngineArgs): Record<string, string>;
  /** Wait until the unit's probe reports ok (throws on timeout or unit failure). */
  waitHealthy(unit: EngineUnit, timeoutMs?: number): Promise<void>;
}

const INFERENCE_UNITS: readonly EngineUnit[] = ['ot-llm-core', 'ot-llm-embed', 'ot-gufo'];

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
      return `${k}="${v.replace(/(["\\$`])/g, '\\$1')}"`;
    });
  return `# Generated by opentruffle-core (inference supervisor). Do not edit.\n${lines.join('\n')}\n`;
}

function defaultProbes(o: SupervisorOptions): Partial<Record<EngineUnit, EngineProbe>> {
  const base = { clock: o.clock, log: o.log, config: o.config, ...(o.fetch ? { fetch: o.fetch } : {}), retries: 0 };
  const llamaProbe = (engine: LlamaCppEngine): EngineProbe => ({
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
        ...(metrics.status === 'fulfilled'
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
  const gufo = createOpenAICompatClient({ ...base, baseUrl: o.config.engines.gufo_url });
  const http = (url: string): EngineProbe => {
    const c = createOpenAICompatClient({ ...base, baseUrl: url });
    return { health: c.health };
  };
  return {
    'ot-llm-core': llamaProbe(core),
    'ot-llm-embed': { health: embed.health },
    'ot-gufo': { health: gufo.health },
    'ot-searxng': http(o.config.engines.searxng_url),
  };
}

export function createSupervisorControl(o: SupervisorOptions): SupervisorControl {
  const run = o.run ?? execRunner;
  const systemctl = o.systemctl ?? 'systemctl';
  const dataDir = o.dataDir ?? o.config.data_dir;
  const envDir = o.envDir ?? join(dataDir, 'engines');
  const budget = o.memoryBudgetBytes ?? GTT_BUDGET_BYTES;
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
  /** Adapters set by the last restartCore; undefined → keep what the env file already has. */
  let coreAdapters: AdapterPaths | undefined;
  let currentProfile: EngineProfile = o.config.profile;
  /** Serialise unit operations: concurrent start/stop of the same engine would race. */
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  };

  const svc = (unit: EngineUnit) => `${unit}.service`;

  async function systemctlCmd(args: string[], unit?: EngineUnit) {
    const full = ['--user', ...args];
    log.debug('systemctl', { args: full });
    const r = await run(systemctl, full);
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

  async function admit(unit: EngineUnit): Promise<void> {
    const profile = profileOf();
    const need = memoryOf(unit, profile);
    if (need === 0) return;
    let active = 0;
    for (const u of INFERENCE_UNITS) {
      if (u === unit) continue;
      const st = mapActiveState((await showUnit(u)).ActiveState);
      if (st === 'active' || st === 'activating') active += memoryOf(u, profile);
    }
    if (active + need > budget) throw new AdmissionError(unit, need, active, budget);
  }

  function launchEnv(unit: EngineUnit, args: EngineArgs = {}): Record<string, string> {
    const profile = profileOf();
    const extra = args.extra ?? [];
    const env: Record<string, string> = {};
    if (unit === 'ot-llm-core') {
      const files = coreModelFiles(manifest(), profile);
      const previous = readEnvFile(join(envDir, `${unit}.env`));
      const loraList = coreAdapters ? loraArgs(coreAdapters, dataDir) : shellSplit(previous.OT_LORA_ARGS ?? '');
      const scales = coreAdapters ? formatScales(initialAdapterScales(coreAdapters)) : (previous.OT_LORA_SCALES ?? '');
      env.OT_LORA_ARGS = shellJoin(loraList);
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
    } else if (unit === 'ot-gufo') {
      const gufoProfile: EngineProfile = PROFILES[profile].engine === 'gufo' ? profile : 'turbo';
      Object.assign(env, gufoEnv(gufoProfile, { port: PORTS.gufo, slots: o.config.engines.parallel }));
      if (extra.length > 0) env.OT_GUFO_EXTRA_ARGS = shellJoin(extra);
    } else if (extra.length > 0) {
      env.OT_EXTRA_ARGS = shellJoin(extra);
    }
    Object.assign(env, args.env ?? {});
    return env;
  }

  function writeLaunchEnv(unit: EngineUnit, args?: EngineArgs): void {
    const env = launchEnv(unit, args);
    mkdirSync(envDir, { recursive: true });
    const path = join(envDir, `${unit}.env`);
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, envFileText(env), { mode: 0o640 });
    renameSync(tmp, path);
  }

  async function waitHealthy(unit: EngineUnit, timeoutMs = healthTimeout): Promise<void> {
    const probe = probes[unit];
    if (!probe) return;
    const deadline = o.clock.now() + timeoutMs;
    let last: EngineHealth | undefined;
    for (;;) {
      last = await probe.health();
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
      await sleep(o.clock, pollMs);
    }
  }

  async function startUnit(unit: EngineUnit, args?: EngineArgs, verb: 'start' | 'restart' = 'start') {
    if (!managed) {
      log.info('engines are managed externally (engines.supervisor = none); waiting for health only', { unit });
      await waitHealthy(unit);
      return;
    }
    if (verb === 'start') await admit(unit);
    writeLaunchEnv(unit, args);
    const r = await systemctlCmd([verb, svc(unit)], unit);
    if (r.code !== 0) {
      throw new SupervisorError(`systemctl ${verb} ${svc(unit)} failed (${r.code}): ${r.stderr.trim()}`, unit);
    }
    log.info(`engine ${verb}ed`, { unit });
    await waitHealthy(unit);
    if (unit === 'ot-llm-core') {
      // llama-server loads --lora adapters at scale 0 (--lora-init-without-apply): apply the scales.
      const scales = parseScales(readEnvFile(join(envDir, `${unit}.env`)).OT_LORA_SCALES ?? '');
      const probe = probes[unit];
      if (scales.length > 0 && probe?.setAdapterScales) {
        await probe.setAdapterScales(scales);
        log.info('adapter scales applied', { scales });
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

  return {
    start: (unit, args) => serial(() => startUnit(EngineUnit.parse(unit), args)),
    stop: (unit) => serial(() => stopUnit(EngineUnit.parse(unit))),

    restartCore: (adapters) =>
      serial(async () => {
        const profile = profileOf();
        if (!PROFILES[profile].dreamWeights) {
          throw new SupervisorError(`${WEIGHT_UPDATES_REQUIRE_STANDARD} (current profile: ${profile})`, 'ot-llm-core');
        }
        // Validate paths before touching the running engine.
        loraArgs(adapters, dataDir);
        coreAdapters = { ...adapters };
        await startUnit('ot-llm-core', undefined, 'restart');
      }),

    status: () => Promise.all(EngineUnit.options.map((u) => unitStatus(u))),

    applyProfile: (profile) =>
      serial(async () => {
        const spec = PROFILES[profile];
        for (const u of INFERENCE_UNITS) if (!spec.units.includes(u)) await stopUnit(u);
        const prev = currentProfile;
        currentProfile = profile;
        try {
          for (const u of spec.units) await startUnit(u);
        } catch (e) {
          currentProfile = prev;
          throw e;
        }
      }),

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

export function createFakeSupervisor(o: { running?: EngineUnit[]; clock?: { now(): number } } = {}): FakeSupervisor {
  const calls: FakeSupervisorCall[] = [];
  const running = new Set<EngineUnit>(o.running ?? ['ot-llm-core', 'ot-llm-embed']);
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
      running.add('ot-llm-core');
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
        ...(unit === 'ot-llm-core' && paths.length > 0
          ? { adapters: paths.map((path, id) => ({ id, path, scale: scales[id]?.scale ?? 0 })) }
          : {}),
      }));
    },
  };
}
