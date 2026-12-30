import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AgentApi,
  type ChatEngine,
  type Clock,
  DATA_SUBDIRS,
  type DreamDeps,
  type EngineProfile,
  type EventBus,
  type JobQueue,
  type Logger,
  type MemoryApi,
  type Notifier,
  type OtConfig,
  PATHS,
  type Retriever,
  type SettingsRepo,
  type SqlDb,
  type Supervisor,
} from '@opentruffle/shared';
import type { BaseModelStatus, EvalPackStatus } from './evalpack.js';
import { MIN_JUDGE_ITEMS } from './gate.js';
import type { Store } from './store.js';

/** This package's prompts directory (works from both src/ and dist/). */
export const DREAM_PROMPTS_DIR = fileURLToPath(new URL('../prompts/', import.meta.url));

export const PROMPT_NAMES = ['datagen', 'summary', 'rewrite'] as const;
export type PromptName = (typeof PROMPT_NAMES)[number];
export type Prompts = Record<PromptName, string>;

/** Load every prompt (`prompts/<name>.md`); `overrides` replace individual prompts. */
export function loadPrompts(overrides: Partial<Prompts> = {}, dir: string = DREAM_PROMPTS_DIR): Prompts {
  const out = {} as Prompts;
  for (const name of PROMPT_NAMES) {
    const o = overrides[name];
    if (o !== undefined) {
      out[name] = o;
      continue;
    }
    const file = join(dir, `${name}.md`);
    if (!existsSync(file)) throw new Error(`dream prompt missing: ${file}`);
    out[name] = readFileSync(file, 'utf8').trim();
  }
  return out;
}

/** Host paths Dream reads and writes (§2.3). */
export interface DreamPaths {
  dataDir: string;
  /** `<data>/adapters` (mounted at /adapters in the trainer and the core engine). */
  adapters: string;
  /** `<data>/dream` (one `<night>/` work dir per night, mounted at /work). */
  dream: string;
  /** `<data>/evals` (the eval pack, mounted read-only at /evals). */
  evals: string;
  /** HF bf16 checkpoint of the core model (mounted read-only at /base). */
  baseModel: string;
}

export function dreamPaths(dataDir: string, baseModelDir?: string): DreamPaths {
  return {
    dataDir,
    adapters: join(dataDir, DATA_SUBDIRS.adapters),
    dream: join(dataDir, DATA_SUBDIRS.dream),
    evals: join(dataDir, DATA_SUBDIRS.evals),
    baseModel: baseModelDir ?? join(dataDir, DATA_SUBDIRS.models, 'core-hf', 'Qwen4-35B-A3B'),
  };
}

/** Container paths of the trainer's mounts (TrainerConfig defaults). */
export const CONTAINER = { base: '/base', work: '/work', adapters: '/adapters', evals: '/evals' } as const;

export type TrainerRunner = NonNullable<DreamDeps['trainer']> & {
  /** Stop and remove orphaned trainer/doctor containers left running after a crash. */
  stopOrphans?(): Promise<void>;
};

/** Profiles that support Dream LoRA weight updates (`ot-llm-core` on llama.cpp, `ot-gufo` on turbo). */
export const WEIGHT_PROFILES: ReadonlySet<EngineProfile> = new Set<EngineProfile>(['standard', 'lean', 'turbo']);

/** Chat engine unit for a profile (`ot-gufo` on turbo/max, `ot-llm-core` on standard/lean). */
export function chatUnitForProfile(profile: EngineProfile): 'ot-llm-core' | 'ot-gufo' {
  return profile === 'turbo' || profile === 'max' ? 'ot-gufo' : 'ot-llm-core';
}
export const UNMANAGED_ENGINES =
  'the engines run outside opentruffle here, and training would have to stop and restart them';

/**
 * True when core runs as a user-level desktop install (`./install.sh`) rather than a system
 * appliance under `/var/lib/opentruffle`, so Dream repair hints name `./install.sh dream` instead
 * of the appliance's `sudo .../deploy/install.sh` command.
 */
export function isDesktopInstall(
  config: Pick<OtConfig, 'data_dir' | 'dev'>,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): boolean {
  if (env.OT_UPDATE_UNIT?.trim().startsWith('user:')) return true;
  const dataDir = resolve(config.data_dir);
  const applianceRoot = resolve(PATHS.dataDir);
  if (dataDir === applianceRoot || dataDir.startsWith(`${applianceRoot}/`)) return false;
  if (config.dev) return true;
  const userHome = resolve(home);
  return dataDir === userHome || dataDir.startsWith(`${userHome}/`);
}

/** `dream_state` key recording that Dream or `doctor` stopped inference engines (for crash recovery). */
export const ENGINES_STOPPED_KEY = 'engines.stopped_by';

export interface StoppedEnginesMarker {
  by: 'dream' | 'doctor';
  rerank: boolean;
  at: number;
  /** Only retry failed starts in the same process. A reboot must check the full set again. */
  pending?: { core: boolean; embed: boolean; rerank: boolean };
}

/** Whether `ot-llm-rerank` is configured or currently running and should be stopped/restarted around training. */
export async function shouldManageRerank(ctx: Pick<DreamContext, 'config' | 'supervisor'>): Promise<boolean> {
  if (ctx.config.engines.rerank_url) return true;
  try {
    const st = (await ctx.supervisor.status()).find((s) => s.unit === 'ot-llm-rerank');
    return st?.state === 'active' || st?.state === 'activating';
  } catch {
    return false;
  }
}

/** Tunables; defaults follow the spec (§4.7, shared DREAM constants). */
export interface DreamTuning {
  minLessons: number;
  minScoredTokens: number;
  /** Time kept after the trainer's deadline for core restart, generation evals, gate and summary. */
  postTrainerReserveMs: number;
  /** Below this much training time the night is skipped instead of started. */
  minTrainingMs: number;
  /** How long a woken trainer gets to checkpoint before it is killed. */
  wakeStopTimeoutMs: number;
  /** Moments per datagen request. */
  datagenBatch: number;
  /** Moments sent to the datagen model per night (oldest first; the rest wait for the next night). */
  maxMomentsPerNight: number;
  /** Personalization items per kind (gold, authored). */
  maxPersonalization: number;
  /** User-unchanged anchors: at least this many, else a quarter of the lesson records. */
  minUserAnchors: number;
  maxUserAnchors: number;
  /** Days of history the anchor sampler looks back over. */
  anchorLookbackDays: number;
  /**
   * Held-out personalization items a night needs before it is worth training: below this the
   * night is skipped and its lessons wait. The promotion gate keeps its own fixed minimum
   * (`MIN_JUDGE_ITEMS`) on the trainer's results whatever this is set to.
   */
  minJudgeItems: number;
  /** Minimum free bytes required on the data filesystem before a Dream night or smoke test runs. */
  minFreeDiskBytes: number;
  /** Orchestrator tick period. */
  tickMs: number;
}

export const GIB = 1024 ** 3;
/** Default free disk floor before Dream writes caches, checkpoints and adapters (10 GiB). */
export const DEFAULT_MIN_FREE_DISK_BYTES = 10 * GIB;

/** Available bytes on the filesystem containing `dir` (walking up to an existing ancestor), or null. */
export function defaultFreeDiskBytes(dir: string): number | null {
  try {
    let cur = dir;
    while (!existsSync(cur)) {
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    const st = statfsSync(cur);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

export const DEFAULT_TUNING: DreamTuning = {
  minLessons: 40,
  minScoredTokens: 50_000,
  postTrainerReserveMs: 55 * 60_000,
  minTrainingMs: 20 * 60_000,
  wakeStopTimeoutMs: 45_000,
  datagenBatch: 6,
  maxMomentsPerNight: 400,
  maxPersonalization: 32,
  minUserAnchors: 16,
  maxUserAnchors: 200,
  anchorLookbackDays: 30,
  minJudgeItems: MIN_JUDGE_ITEMS,
  minFreeDiskBytes: DEFAULT_MIN_FREE_DISK_BYTES,
  tickMs: 60_000,
};

/** Everything the Dream internals share. */
export interface DreamContext {
  db: SqlDb;
  bus: EventBus;
  jobs: JobQueue;
  clock: Clock;
  log: Logger;
  settings: SettingsRepo;
  config: OtConfig;
  chat: ChatEngine;
  supervisor: Supervisor;
  agent: AgentApi;
  memory: MemoryApi;
  retriever: Retriever;
  notifier: Notifier;
  store: Store;
  newId: () => string;
  prompts: Prompts;
  paths: DreamPaths;
  tuning: DreamTuning;
  /** The engine profile in use (dream weights need `standard` or `lean`). */
  profile: () => EngineProfile;
  baseModel: string;
  /**
   * Quick check of the likelihood eval pack the trainer needs (§4.7.5); null when the trainer in
   * use brings its own evals (FakeTrainer in tests and dev), so no pack is required.
   */
  evalPack: (() => EvalPackStatus) | null;
  /**
   * Quick check of the HF bf16 training checkpoint mounted at `/base:ro` in the container trainer;
   * null when using an injected fake trainer that does not mount host weights.
   */
  baseModelCheck?: (() => BaseModelStatus) | null;
  /** Free disk bytes reader for the pre-night disk-space check (default `statfsSync`). */
  freeDiskBytes: (dir: string) => number | null;
}
