/**
 * Engine profiles (§0, §2.4, §2.5, §2.6): which engine serves chat, which units run, which model
 * files are needed, whether Dream can update weights, and the memory each unit is admitted with.
 */
import {
  EMBED_ENGINE_DEFAULTS,
  type EngineProfile,
  type EngineUnit,
  type ModelManifest,
  type ModelRole,
  type OtConfig,
} from '@opentruffle/shared';
import { GUFO_MODELS } from './gufo.js';

const GB = 1e9;

/** Total GTT the supervisor admits engines into: `ttm.pages_limit=29360128` pages × 4 KiB = 112 GiB. */
export const GTT_BUDGET_BYTES = 29_360_128 * 4096;

export const CORE_REPO = 'unsloth/Qwen4-35B-A3B-GGUF';
export const CORE_MODEL_DIR = 'core/Qwen4-35B-A3B';
export const MMPROJ_FILE = 'mmproj-BF16.gguf';
export const DREAM_BASE_REPO = 'Qwen/Qwen4-35B-A3B';
export const MAX_REPO = 'Qwen/Qwen3.8-Flash-Next';
export const SHERPA_REPO = 'k2-fsa/sherpa-onnx';

export type CoreQuant = 'UD-Q6_K_XL' | 'UD-Q4_K_XL';

/** A file (or file set) the registry downloads. Local paths are relative to `<dataDir>/models`. */
export type ModelSource =
  | {
      kind: 'hf';
      role: ModelRole;
      repo: string;
      revision: string;
      /** Globs over repo paths (`*` within a segment, `**` across segments). */
      include: string[];
      /** Directory the repo paths are placed under. */
      localDir: string;
    }
  | {
      kind: 'github-release';
      role: ModelRole;
      repo: string;
      tag: string;
      asset: string;
      /** File path, or the directory an archive is extracted to. */
      localPath: string;
      extract?: 'tar.bz2';
    };

export interface ProfileSpec {
  name: EngineProfile;
  /** Engine kind serving chat. */
  engine: 'llamacpp' | 'gufo';
  /** The unit serving chat. */
  chatUnit: 'ot-llm-core' | 'ot-gufo';
  /** Inference units that run in this profile (searxng/browser are profile independent). */
  units: EngineUnit[];
  coreQuant?: CoreQuant;
  gufoModel?: string;
  /** Whether Dream can apply LoRA adapters (§4.7.1 requires profile=standard). */
  dreamWeights: boolean;
  /** GTT admitted per unit (§2.6 estimates: weights + KV/compute + adapters). */
  memoryBytes: Partial<Record<EngineUnit, number>>;
}

const EMBED_BYTES = 1.5 * GB;

export const PROFILES: Record<EngineProfile, ProfileSpec> = {
  standard: {
    name: 'standard',
    engine: 'llamacpp',
    chatUnit: 'ot-llm-core',
    units: ['ot-llm-core', 'ot-llm-embed'],
    coreQuant: 'UD-Q6_K_XL',
    dreamWeights: true,
    // 52.2 GB weights + ~1 GB mmproj + ≤14 GB KV/compute + <0.5 GB adapters
    memoryBytes: { 'ot-llm-core': 67.7 * GB, 'ot-llm-embed': EMBED_BYTES },
  },
  lean: {
    name: 'lean',
    engine: 'llamacpp',
    chatUnit: 'ot-llm-core',
    units: ['ot-llm-core', 'ot-llm-embed'],
    coreQuant: 'UD-Q4_K_XL',
    dreamWeights: true,
    memoryBytes: { 'ot-llm-core': 51.7 * GB, 'ot-llm-embed': EMBED_BYTES },
  },
  turbo: {
    name: 'turbo',
    engine: 'gufo',
    chatUnit: 'ot-gufo',
    units: ['ot-gufo', 'ot-llm-embed'],
    coreQuant: 'UD-Q6_K_XL',
    gufoModel: GUFO_MODELS.turbo as string,
    dreamWeights: false,
    memoryBytes: { 'ot-gufo': 67.2 * GB, 'ot-llm-embed': EMBED_BYTES },
  },
  max: {
    name: 'max',
    engine: 'gufo',
    chatUnit: 'ot-gufo',
    units: ['ot-gufo', 'ot-llm-embed'],
    gufoModel: GUFO_MODELS.max as string,
    dreamWeights: false,
    // 65–95 GB weights + KV/compute
    memoryBytes: { 'ot-gufo': 105 * GB, 'ot-llm-embed': EMBED_BYTES },
  },
};

export function profileSpec(p: EngineProfile): ProfileSpec {
  return PROFILES[p];
}

/** Base URL of the chat engine for the configured profile. */
export function chatEngineUrl(config: OtConfig): string {
  return PROFILES[config.profile].engine === 'gufo' ? config.engines.gufo_url : config.engines.core_url;
}

/** Repo revisions to resolve (the registry pins the resolved commit in manifest.json). */
export const DEFAULT_REVISIONS: Record<string, string> = {
  [CORE_REPO]: 'main',
  [EMBED_ENGINE_DEFAULTS.hfRepo]: 'main',
  [DREAM_BASE_REPO]: 'main',
  [MAX_REPO]: 'main',
  [SHERPA_REPO]: 'asr-models',
};

/** Model files a profile needs (§2.5), optionally including the bf16 Dream base. */
export function modelSourcesFor(
  profile: EngineProfile,
  o: { includeDreamBase?: boolean; revisions?: Record<string, string> } = {},
): ModelSource[] {
  const spec = PROFILES[profile];
  const rev = (repo: string) => o.revisions?.[repo] ?? DEFAULT_REVISIONS[repo] ?? 'main';
  const out: ModelSource[] = [];
  if (spec.coreQuant) {
    out.push({
      kind: 'hf',
      role: 'core',
      repo: CORE_REPO,
      revision: rev(CORE_REPO),
      include: [`${spec.coreQuant}/*.gguf`],
      localDir: CORE_MODEL_DIR,
    });
  }
  if (spec.engine === 'llamacpp' || spec.coreQuant) {
    out.push({
      kind: 'hf',
      role: 'mmproj',
      repo: CORE_REPO,
      revision: rev(CORE_REPO),
      include: [MMPROJ_FILE],
      localDir: CORE_MODEL_DIR,
    });
  }
  if (profile === 'max') {
    out.push({
      kind: 'hf',
      role: 'max',
      repo: MAX_REPO,
      revision: rev(MAX_REPO),
      include: ['**'],
      localDir: 'max/Qwen3.8-Flash-Next',
    });
  }
  out.push({
    kind: 'hf',
    role: 'embed',
    repo: EMBED_ENGINE_DEFAULTS.hfRepo,
    revision: rev(EMBED_ENGINE_DEFAULTS.hfRepo),
    include: [EMBED_ENGINE_DEFAULTS.filename],
    localDir: 'embed',
  });
  out.push(
    {
      kind: 'github-release',
      role: 'stt',
      repo: SHERPA_REPO,
      tag: 'asr-models',
      asset: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2',
      localPath: 'speech/parakeet-tdt-0.6b-v3-int8',
      extract: 'tar.bz2',
    },
    {
      kind: 'github-release',
      role: 'vad',
      repo: SHERPA_REPO,
      tag: 'asr-models',
      asset: 'ten-vad.onnx',
      localPath: 'speech/ten-vad.onnx',
    },
    {
      kind: 'github-release',
      role: 'tts',
      repo: SHERPA_REPO,
      tag: 'tts-models',
      asset: 'kokoro-multi-lang-v1_0.tar.bz2',
      localPath: 'speech/kokoro-multi-lang-v1_0',
      extract: 'tar.bz2',
    },
  );
  if (o.includeDreamBase && spec.dreamWeights) {
    out.push({
      kind: 'hf',
      role: 'core_hf',
      repo: DREAM_BASE_REPO,
      revision: rev(DREAM_BASE_REPO),
      include: ['*.safetensors', '*.json', 'tokenizer*', '*.jinja', 'merges.txt', 'vocab.json'],
      localDir: 'core-hf/Qwen4-35B-A3B',
    });
  }
  return out;
}

/** The first file of a (possibly split) GGUF set: `-00001-of-0000N` wins, else the sole file. */
export function firstGgufSplit(paths: readonly string[]): string | undefined {
  const ggufs = paths.filter((p) => p.endsWith('.gguf')).sort();
  return ggufs.find((p) => /-0*1-of-\d+\.gguf$/.test(p)) ?? (ggufs.length === 1 ? ggufs[0] : ggufs[0]);
}

/** Local (models-relative) paths of the core model and mmproj for a profile, from the manifest. */
export function coreModelFiles(
  manifest: ModelManifest | null,
  profile: EngineProfile,
): { model: string; mmproj: string } {
  const quant = PROFILES[profile].coreQuant ?? 'UD-Q6_K_XL';
  const core = (manifest?.files ?? [])
    .filter((f) => f.role === 'core' && f.local_path.includes(`/${quant}/`))
    .map((f) => f.local_path);
  const model =
    firstGgufSplit(core) ??
    // Before the manifest exists, fall back to the §2.4 file name for the default split.
    `${CORE_MODEL_DIR}/${quant}/Qwen4-35B-A3B-${quant}-00001-of-00002.gguf`;
  const mmproj = manifest?.files.find((f) => f.role === 'mmproj')?.local_path ?? `${CORE_MODEL_DIR}/${MMPROJ_FILE}`;
  return { model, mmproj };
}
