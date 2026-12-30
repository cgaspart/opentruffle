/**
 * @opentruffle/dream — Layer 3 (§4.7): the nightly Dream orchestrator. It mines moments from the
 * day, writes and lints lessons, exports the self-distillation dataset, runs the trainer container,
 * runs the generation evals, gates promotion on a paired bootstrap, keeps every adapter (rollback
 * and reset) and writes the night's summary and orb palette.
 *
 * Factories (shared/interfaces.ts): `createDream(deps): DreamApi`, `http(deps): Hono`,
 * `tools(deps): ToolProvider`. Migrations (range 0600–0699): `dreamMigrationSource()`.
 */
import { fileURLToPath } from 'node:url';
import { createIdGenerator } from '@opentruffle/kernel';
import {
  type CreateDream,
  type DreamApi,
  type DreamDeps,
  type EngineProfile,
  JOB_TYPES,
  type ToolProvider,
} from '@opentruffle/shared';
import type { Hono } from 'hono';
import type { AdapterRegistry } from './adapters.js';
import {
  DEFAULT_TUNING,
  type DreamContext,
  type DreamTuning,
  defaultFreeDiskBytes,
  dreamPaths,
  loadPrompts,
  type Prompts,
} from './context.js';
import { type DoctorOutcome, type DoctorRunner, runDoctor } from './doctor.js';
import { checkBaseModel, checkEvalPack } from './evalpack.js';
import { createDreamHttp } from './http.js';
import { createOrchestrator, type Orchestrator } from './orchestrator.js';
import { createStore, type Store } from './store.js';
import { dreamToolProvider } from './tools.js';
import { createContainerTrainer } from './trainer-client.js';

export * from './adapters.js';
export * from './context.js';
export * from './datagen.js';
export * from './doctor.js';
export * from './evalgen.js';
export * from './evalpack.js';
export * from './export.js';
export * from './fake-trainer.js';
export * from './gate.js';
export * from './http.js';
export * from './idle.js';
export * from './lint.js';
export * from './moments.js';
export * from './orchestrator.js';
export * from './palette.js';
export * from './store.js';
export * from './summary.js';
export * from './tools.js';
export * from './trainer-client.js';

// ---------------------------------------------------------------------------
// Migrations (range 0600–0699, §8.1)
// ---------------------------------------------------------------------------

/** This package's migrations directory (works from both src/ and dist/). */
export const DREAM_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
/** Migration source for `@opentruffle/db`'s `migrate(db, {sources})`. */
export const dreamMigrationSource = (): { owner: 'dream'; dir: string } => ({
  owner: 'dream',
  dir: DREAM_MIGRATIONS_DIR,
});

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface DreamOptions {
  /** Data directory (default `config.data_dir`). */
  dataDir?: string;
  /** Host directory of the HF bf16 base checkpoint (default `<data>/models/core-hf/Qwen4-35B-A3B`). */
  baseModelDir?: string;
  /** Base model name recorded on adapters. */
  baseModel?: string;
  prompts?: Partial<Prompts>;
  tuning?: Partial<DreamTuning>;
  /**
   * The engine profile the engines run now. Default: the supervisor's live `profile()` when it has
   * one (the inference SupervisorControl does; profiles change at runtime via PUT /system/profile),
   * else `config.profile`.
   */
  profile?: () => EngineProfile;
  /** Smoke-test runner (default: the trainer when it has `doctor`, else the trainer container). */
  doctorRunner?: DoctorRunner;
  /** Hardware acceptance only. Use the existing scheduled flight when there is too little personal data. */
  verifySkippedNights?: boolean;
  /**
   * Whether nights and the smoke test require the likelihood eval pack in `<data>/evals`
   * (§4.7.5). Default: true with the container trainer (it mounts the pack and fails closed
   * without it), false with an injected trainer (FakeTrainer writes its own evals).
   */
  requireEvalPack?: boolean;
  /**
   * Whether nights and the smoke test check that the bf16 base checkpoint exists under
   * `<data>/models/core-hf/...` before stopping the engines. Default: true with the container
   * trainer, false with an injected trainer.
   */
  requireBaseModel?: boolean;
  /** Container CLI for the default trainer (default `podman`). */
  containerBin?: string;
  /** Start the tick loop and boot recovery (default true). */
  autoStart?: boolean;
  /** Register the `dream.tick` job handler (default true). */
  registerJobs?: boolean;
  /** Override free disk space check (default: `statfsSync` on `dataDir`). */
  freeDiskBytes?: (dir: string) => number | null;
}

export type DreamModuleDeps = DreamDeps & DreamOptions;

/** The full Dream module: DreamApi plus what the server, `ot` and tests use. */
export interface DreamModule extends DreamApi {
  ctx: DreamContext;
  store: Store;
  orchestrator: Orchestrator;
  registry: AdapterRegistry;
  toolProvider: ToolProvider;
  routes(): Hono;
  /** The install/post-update smoke test (`ot dream doctor`). */
  doctor(o?: { steps?: number; maxSeqLen?: number; signal?: AbortSignal }): Promise<DoctorOutcome>;
  start(): void;
  stop(): Promise<void>;
  whenIdle(): Promise<void>;
}

/**
 * DreamDeps.supervisor is the plain `Supervisor`; the composition root passes a
 * `ProfileSupervisor` (shared/interfaces.ts). Use its `profile()` when present so a runtime profile
 * switch is seen at night start; fall back to the static config (the CLI's composed module).
 */
function liveProfile(deps: DreamModuleDeps): () => EngineProfile {
  const sup = deps.supervisor as Partial<{ profile(): EngineProfile }>;
  return () => {
    if (typeof sup.profile === 'function') {
      try {
        return sup.profile();
      } catch {
        // fall through to the configured profile
      }
    }
    return deps.config.profile;
  };
}

function buildModule(deps: DreamModuleDeps): DreamModule {
  const log = deps.log.child({ pkg: 'dream' });
  const dataDir = deps.dataDir ?? deps.config.data_dir;
  const paths = dreamPaths(dataDir, deps.baseModelDir ?? deps.config.dream.base_model_dir);
  const store = createStore(deps.db);
  const ctx: DreamContext = {
    db: deps.db,
    bus: deps.bus,
    jobs: deps.jobs,
    clock: deps.clock,
    log,
    settings: deps.settings,
    config: deps.config,
    chat: deps.chat,
    supervisor: deps.supervisor,
    agent: deps.agent,
    memory: deps.memory,
    retriever: deps.retriever,
    notifier: deps.notifier,
    store,
    newId: createIdGenerator(deps.clock),
    prompts: loadPrompts(deps.prompts),
    paths,
    tuning: { ...DEFAULT_TUNING, ...deps.tuning },
    profile: deps.profile ?? liveProfile(deps),
    baseModel: deps.baseModel ?? 'Qwen/Qwen4-35B-A3B',
    evalPack: (deps.requireEvalPack ?? !deps.trainer) ? () => checkEvalPack(paths.evals) : null,
    baseModelCheck: (deps.requireBaseModel ?? !deps.trainer) ? () => checkBaseModel(paths.baseModel) : null,
    freeDiskBytes: deps.freeDiskBytes ?? defaultFreeDiskBytes,
  };
  const container =
    deps.trainer && deps.doctorRunner
      ? null
      : createContainerTrainer({
          image: deps.config.dream.trainer_image,
          paths,
          log,
          stopTimeoutS: Math.ceil(ctx.tuning.wakeStopTimeoutMs / 1000),
          ...(deps.containerBin ? { bin: deps.containerBin } : {}),
        });
  const trainer = deps.trainer ?? (container as NonNullable<typeof container>);
  const doctorRunner: DoctorRunner =
    deps.doctorRunner ??
    (typeof (trainer as Partial<DoctorRunner>).doctor === 'function'
      ? (trainer as unknown as DoctorRunner)
      : (container as NonNullable<typeof container>));
  const verifySkips = deps.verifySkippedNights ?? (!deps.trainer && process.env.OT_DREAM_VERIFY_SKIPS === '1');
  const orchestrator = createOrchestrator(ctx, trainer, verifySkips ? doctorRunner : undefined);
  const toolProvider = dreamToolProvider({ store, orchestrator });
  const doctor = (o: { steps?: number; maxSeqLen?: number; signal?: AbortSignal } = {}) =>
    orchestrator.exclusive('the smoke test', () => runDoctor(ctx, orchestrator.registry, doctorRunner, o));

  return {
    status: () => orchestrator.status(),
    runNow: () => orchestrator.runNow(),
    wake: () => orchestrator.wake(),
    activate: (id) => orchestrator.activate(id),
    noteActivity: (source, at) => orchestrator.noteActivity(source, at),
    ctx,
    store,
    orchestrator,
    registry: orchestrator.registry,
    toolProvider,
    routes: () => createDreamHttp({ ctx, orchestrator, doctor }),
    doctor,
    start: () => orchestrator.start(),
    stop: () => orchestrator.stop(),
    whenIdle: () => orchestrator.whenIdle(),
  };
}

/**
 * One Dream module per database: the orchestrator holds the night in flight, so createDream, http
 * and tools must share it (a second orchestrator could start a concurrent night).
 */
const modules = new WeakMap<object, { module: DreamModule; claimed: boolean }>();

/** The module for these deps (built once per database). */
function moduleFor(deps: DreamModuleDeps): DreamModule {
  const hit = modules.get(deps.db);
  if (hit) return hit.module;
  const module = buildModule(deps);
  modules.set(deps.db, { module, claimed: false });
  return module;
}

/** Build the Dream module, register `dream.tick` and start the nightly loop. */
export const createDream = ((deps: DreamModuleDeps): DreamModule => {
  // Reuse a module http()/tools() built first; a second createDream on the same database (a
  // restart) gets a fresh one.
  const hit = modules.get(deps.db);
  let m: DreamModule;
  if (hit && !hit.claimed) {
    hit.claimed = true;
    m = hit.module;
  } else {
    m = buildModule(deps);
    modules.set(deps.db, { module: m, claimed: true });
  }
  if (deps.registerJobs !== false) {
    deps.jobs.register(JOB_TYPES.dreamTick, () => m.orchestrator.tick(), { concurrency: 1 });
  }
  if (deps.autoStart !== false) m.start();
  return m;
}) satisfies CreateDream;

/** Dream routes (§3.4); shares the module createDream built for the same database. */
export function http(deps: DreamModuleDeps & { dream?: DreamModule }): Hono {
  return (deps.dream ?? moduleFor(deps)).routes();
}

/** Dream tools; shares the module createDream built for the same database. */
export function tools(deps: DreamModuleDeps & { dream?: DreamModule }): ToolProvider {
  return (deps.dream ?? moduleFor(deps)).toolProvider;
}
