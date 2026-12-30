/**
 * Engine profiles (§0, §2.4, §2.5, §2.6): which engine serves chat, which units run, which model
 * files are needed, whether Dream can update weights, and the memory each unit is admitted with.
 */
import {
  CORE_ENGINE_DEFAULTS,
  EMBED_ENGINE_DEFAULTS,
  type EngineProfile,
  type EngineUnit,
  type HardwareProfile,
  type ModelManifest,
  type ModelRole,
  type OtConfig,
} from '@opentruffle/shared';
import { GUFO_MODELS } from './gufo.js';

const GB = 1e9;
const GIB = 1024 ** 3;

/** Total GTT the supervisor admits engines into on 128 GB Strix Halo: `ttm.pages_limit=29360128` × 4 KiB = 112 GiB. */
export const GTT_BUDGET_BYTES = 29_360_128 * 4096;
/** GTT budget on 64 GB Strix Halo: `ttm.pages_limit=14680064` × 4 KiB = 56 GiB. */
export const STRIX_64_GTT_BUDGET_BYTES = 14_680_064 * 4096;

export interface HardwareProfileSpec {
  name: HardwareProfile;
  label: string;
  /** Default engine profile selected by the installer on this hardware. */
  defaultProfile: EngineProfile;
  /** Default total context across 4 slots (`[engines] ctx_total`). */
  defaultCtxTotal: number;
  /** Memory budget (bytes) the supervisor admits engines into. */
  memoryBudgetBytes: number;
  /** Linux `ttm.pages_limit` (4 KiB pages) for AMD unified memory, or null on non-AMD hardware. */
  ttmPagesLimit: number | null;
  /** Minimum host RAM (GiB) checked by the appliance preflight. */
  minRamGiB: number;
  /** Minimum free disk (GB) under data_dir checked by preflight. */
  minDiskGB: number;
  /** Whether nightly QLoRA Dream training is supported out of the box with the default base model. */
  dreamDefaultEnabled: boolean;
}

export const HARDWARE_PROFILES: Record<HardwareProfile, HardwareProfileSpec> = {
  'strix-128': {
    name: 'strix-128',
    label: 'AMD Strix Halo (128 GB unified)',
    defaultProfile: 'standard',
    defaultCtxTotal: CORE_ENGINE_DEFAULTS.ctxTotal,
    memoryBudgetBytes: GTT_BUDGET_BYTES,
    ttmPagesLimit: 29_360_128,
    minRamGiB: 120,
    minDiskGB: 300,
    dreamDefaultEnabled: true,
  },
  'strix-64': {
    name: 'strix-64',
    label: 'AMD Strix Halo (64 GB unified)',
    defaultProfile: 'lean',
    defaultCtxTotal: 131_072,
    memoryBudgetBytes: STRIX_64_GTT_BUDGET_BYTES,
    ttmPagesLimit: 14_680_064,
    minRamGiB: 58,
    minDiskGB: 150,
    dreamDefaultEnabled: false,
  },
  cuda: {
    name: 'cuda',
    label: 'Linux NVIDIA CUDA (24–48+ GB VRAM)',
    defaultProfile: 'lean',
    defaultCtxTotal: 131_072,
    memoryBudgetBytes: 56 * GIB,
    ttmPagesLimit: null,
    minRamGiB: 28,
    minDiskGB: 150,
    dreamDefaultEnabled: true,
  },
  'apple-silicon': {
    name: 'apple-silicon',
    label: 'Apple Silicon macOS (64–128 GB unified, external engine)',
    defaultProfile: 'lean',
    defaultCtxTotal: 131_072,
    memoryBudgetBytes: STRIX_64_GTT_BUDGET_BYTES,
    ttmPagesLimit: null,
    minRamGiB: 48,
    minDiskGB: 100,
    dreamDefaultEnabled: false,
  },
};

export function hardwareProfileSpec(hw: HardwareProfile = 'strix-128'): HardwareProfileSpec {
  return HARDWARE_PROFILES[hw];
}

export function hardwareMemoryBudgetBytes(hw: HardwareProfile = 'strix-128'): number {
  return HARDWARE_PROFILES[hw].memoryBudgetBytes;
}

export const CORE_REPO = 'unsloth/Qwen4-35B-A3B-GGUF';
export const CORE_MODEL_DIR = 'core/Qwen4-35B-A3B';
export const MMPROJ_FILE = 'mmproj-BF16.gguf';
/** The DFlash2 drafter Gufo uses with Qwen4-35B-A3B (`turbo` profile). */
export const TURBO_DRAFT_REPO = 'gufo-org/Qwen4-35B-A3B-DFlash2-GGUF';
export const TURBO_DRAFT_FILE = 'Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf';
export const DREAM_BASE_REPO = 'Qwen/Qwen4-35B-A3B';
/** Unsloth's GGUF build of `Qwen/Qwen3.8-Flash-Next`: the weights Gufo's `flash-next-q4` loads. */
export const MAX_REPO = 'unsloth/Qwen3.8-Flash-Next-GGUF';
/** The DFlash2 drafter Gufo installs with `flash-next-q4`. */
export const MAX_DRAFT_REPO = 'incoai/Qwen3.8-Flash-Next-DFlash2-GGUF';
export const MAX_MODEL_DIR = 'max/Qwen3.8-Flash-Next';
export const SHERPA_REPO = 'k2-fsa/sherpa-onnx';

/**
 * The files Gufo loads for the `max` profile (§2.5 "in Gufo's packaged format, as Gufo
 * specifies"). Gufo's docs/models/qwen3.8-flash-next.md: `gufo model install flash-next-q4`
 * installs the four `UD-Q4_K_XL/*` shards, `mmproj-BF16.gguf` (looked up next to the target) and
 * the DFlash2 drafter; `--model` takes the first shard and Gufo finds the others. Overridable
 * (e.g. when a Gufo release changes its package) through `modelSourcesFor(..., {maxPackage})`.
 */
export interface GufoPackage {
  repo: string;
  /** Directory of the weight shards inside the repo. */
  quantDir: string;
  /** Globs of the weights plus the projector. */
  include: string[];
  /** Repo-relative path of the vision projector. */
  mmproj: string;
  draft?: { repo: string; file: string };
}

export const GUFO_MAX_PACKAGE: GufoPackage = {
  repo: MAX_REPO,
  quantDir: 'UD-Q4_K_XL',
  include: ['UD-Q4_K_XL/*.gguf', MMPROJ_FILE],
  mmproj: MMPROJ_FILE,
  draft: { repo: MAX_DRAFT_REPO, file: 'Qwen3.8-Flash-Next-DFlash2-Q4_K_M.gguf' },
};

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
      /**
       * Pinned sha256 of the asset (64 hex), from DEFAULT_ASSET_DIGESTS. When set, the download
       * must hash to it: the registry refuses anything else, whatever the release says.
       */
      sha256?: string;
    };

export interface ProfileSpec {
  name: EngineProfile;
  /** Engine kind serving chat. */
  engine: 'llamacpp' | 'gufo';
  /** The unit serving chat. */
  chatUnit: 'ot-llm-core' | 'ot-gufo';
  /** Inference units that run in this profile (searxng/browser are profile independent). */
  units: EngineUnit[];
  /** Optional inference units allowed in this profile when installed (e.g. ot-llm-rerank). */
  optionalUnits?: EngineUnit[];
  coreQuant?: CoreQuant;
  gufoModel?: string;
  /** Whether Dream can apply LoRA adapters (§4.7.1 requires profile=standard). */
  dreamWeights: boolean;
  /** GTT admitted per unit (§2.6 estimates: weights + KV/compute + adapters). */
  memoryBytes: Partial<Record<EngineUnit, number>>;
}

const EMBED_BYTES = 1.5 * GB;
const RERANK_BYTES = 1.5 * GB;

export const PROFILES: Record<EngineProfile, ProfileSpec> = {
  standard: {
    name: 'standard',
    engine: 'llamacpp',
    chatUnit: 'ot-llm-core',
    units: ['ot-llm-core', 'ot-llm-embed'],
    optionalUnits: ['ot-llm-rerank'],
    coreQuant: 'UD-Q6_K_XL',
    dreamWeights: true,
    // 52.2 GB weights + ~1 GB mmproj + ≤14 GB KV/compute + <0.5 GB adapters
    memoryBytes: { 'ot-llm-core': 67.7 * GB, 'ot-llm-embed': EMBED_BYTES, 'ot-llm-rerank': RERANK_BYTES },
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
    optionalUnits: ['ot-llm-rerank'],
    coreQuant: 'UD-Q6_K_XL',
    gufoModel: GUFO_MODELS.turbo as string,
    dreamWeights: true,
    memoryBytes: { 'ot-gufo': 67.2 * GB, 'ot-llm-embed': EMBED_BYTES, 'ot-llm-rerank': RERANK_BYTES },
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

/**
 * KV cache + compute per context token of the core engine, from the §2.6 estimate the profiles
 * admit with (≤14 GB for 4 × 131K f16 slots; hybrid linear attention keeps it small).
 */
export const CORE_KV_BYTES_PER_TOKEN = (14 * GB) / CORE_ENGINE_DEFAULTS.ctxTotal;

/** GTT the core engine needs beyond its profile's estimate when launched with `ctxTotal` instead of `baseCtx`. */
export function extraKvBytes(ctxTotal: number, baseCtx: number = CORE_ENGINE_DEFAULTS.ctxTotal): number {
  return Math.max(0, ctxTotal - baseCtx) * CORE_KV_BYTES_PER_TOKEN;
}

export function profileSpec(p: EngineProfile): ProfileSpec {
  return PROFILES[p];
}

/** Base URL of the chat engine for the configured profile. */
export function chatEngineUrl(config: OtConfig): string {
  return PROFILES[config.profile].engine === 'gufo' ? config.engines.gufo_url : config.engines.core_url;
}

/**
 * Release-pinned commits of every Hugging Face repo (§6.4: model changes ship only in releases,
 * pinned and tested together; §9 relies on the pin because Qwen4 is days old). Installs from the
 * same release always get the same weights. `ot models pull --update` (`track: true`) follows
 * `main` instead, and `revisions` overrides either.
 */
export const DEFAULT_REVISIONS: Record<string, string> = {
  [CORE_REPO]: '400b9113d44de8dfb8541a690aebbeaf8f597d3b',
  [TURBO_DRAFT_REPO]: '66d7eb473e4a26ce6331e7cf78a2551b439e341a',
  [EMBED_ENGINE_DEFAULTS.hfRepo]: 'd79decec1ab9442e969e79804515b9c31683d30e',
  [DREAM_BASE_REPO]: 'e45bb9529f2e6c3f4c2c91984926a3e1619f296d',
  [MAX_REPO]: 'f5d175de2cf7f720d45d6064019a81fcf056e986',
  [MAX_DRAFT_REPO]: '4f5a39be8f0a9e9a573ac9824251830a8f4096d9',
};

/**
 * Release-pinned sha256 of every GitHub release asset (the speech models), keyed `<tag>/<asset>`.
 * A Hugging Face revision above is a commit, so the files behind it cannot change. A release tag
 * is only a name: its owner can replace an asset under it, and the digest the release API
 * publishes comes from the same place as the file. A digest listed here is what the download must
 * hash to; a mismatch refuses the file (`resolveGithub` and `installFile` in registry.ts). A value
 * that is not 64 hex characters stops the pull instead of counting as "no pin".
 * `ot models pull --update` follows upstream and does not apply these pins, like the revisions.
 */
export const DEFAULT_ASSET_DIGESTS: Record<string, string> = {
  'asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2':
    '1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9',
  'asr-models/ten-vad.onnx': '718cb7eef47e3cf5ddbe7e967a7503f46b8b469c0706872f494dfa921b486206',
  'tts-models/kokoro-multi-lang-v1_0.tar.bz2': '60703707bc05ccd48d60e1eb723f38b07d6e474795a0b6a588d7220400e0f7a4',
};

export interface ModelSourceOptions {
  includeDreamBase?: boolean;
  /** Per-repo revision overrides (branch, tag or commit). */
  revisions?: Record<string, string>;
  /** Pinned sha256 per release asset, `<tag>/<asset>`, instead of DEFAULT_ASSET_DIGESTS. */
  assetDigests?: Record<string, string>;
  /** Follow each repo's `main` instead of the release-pinned commits (explicit model update). */
  track?: boolean;
  /** Gufo package for the `max` profile (default GUFO_MAX_PACKAGE). */
  maxPackage?: GufoPackage;
}

/** Model files a profile needs (§2.5), optionally including the bf16 Dream base. */
export function modelSourcesFor(profile: EngineProfile, o: ModelSourceOptions = {}): ModelSource[] {
  const spec = PROFILES[profile];
  const rev = (repo: string) => o.revisions?.[repo] ?? (o.track ? undefined : DEFAULT_REVISIONS[repo]) ?? 'main';
  const pin = (tag: string, asset: string) => {
    const sha256 = (o.assetDigests ?? (o.track ? {} : DEFAULT_ASSET_DIGESTS))[`${tag}/${asset}`];
    return sha256 !== undefined ? { sha256 } : {};
  };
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
  if (profile === 'turbo') {
    out.push({
      kind: 'hf',
      role: 'core',
      repo: TURBO_DRAFT_REPO,
      revision: rev(TURBO_DRAFT_REPO),
      include: [TURBO_DRAFT_FILE],
      localDir: `${CORE_MODEL_DIR}/draft`,
    });
  }
  if (profile === 'max') {
    const pkg = o.maxPackage ?? GUFO_MAX_PACKAGE;
    out.push({
      kind: 'hf',
      role: 'max',
      repo: pkg.repo,
      revision: rev(pkg.repo),
      include: [...pkg.include],
      localDir: MAX_MODEL_DIR,
    });
    if (pkg.draft) {
      out.push({
        kind: 'hf',
        role: 'max',
        repo: pkg.draft.repo,
        revision: rev(pkg.draft.repo),
        include: [pkg.draft.file],
        localDir: `${MAX_MODEL_DIR}/draft`,
      });
    }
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
      ...pin('asr-models', 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2'),
      localPath: 'speech/parakeet-tdt-0.6b-v3-int8',
      extract: 'tar.bz2',
    },
    {
      kind: 'github-release',
      role: 'vad',
      repo: SHERPA_REPO,
      tag: 'asr-models',
      asset: 'ten-vad.onnx',
      ...pin('asr-models', 'ten-vad.onnx'),
      localPath: 'speech/ten-vad.onnx',
    },
    {
      kind: 'github-release',
      role: 'tts',
      repo: SHERPA_REPO,
      tag: 'tts-models',
      asset: 'kokoro-multi-lang-v1_0.tar.bz2',
      ...pin('tts-models', 'kokoro-multi-lang-v1_0.tar.bz2'),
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
      include: ['*.safetensors', '*.json', 'tokenizer*', 'tokenizer-compat/*', '*.jinja', 'merges.txt', 'vocab.json'],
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

/** Local (models-relative) paths of what Gufo loads for a profile (turbo: the core GGUF + optional DFlash2 drafter). */
export function gufoModelFiles(
  manifest: ModelManifest | null,
  profile: EngineProfile,
  pkg: GufoPackage = GUFO_MAX_PACKAGE,
): { model: string; mmproj: string; draft?: string } {
  if (profile !== 'max') {
    const core = coreModelFiles(manifest, profile);
    const draftFile = `${CORE_MODEL_DIR}/draft/${TURBO_DRAFT_FILE}`;
    const draft = (manifest?.files ?? []).some((f) => f.local_path === draftFile) ? draftFile : undefined;
    return { ...core, ...(draft ? { draft } : {}) };
  }
  const max = (manifest?.files ?? []).filter((f) => f.role === 'max');
  const shards = max
    .filter((f) => f.local_path.startsWith(`${MAX_MODEL_DIR}/${pkg.quantDir}/`))
    .map((f) => f.local_path);
  const model =
    firstGgufSplit(shards) ??
    // Before the manifest exists, fall back to the name Unsloth uses for the first shard.
    `${MAX_MODEL_DIR}/${pkg.quantDir}/Qwen3.8-Flash-Next-${pkg.quantDir}-00001-of-00004.gguf`;
  const mmproj = `${MAX_MODEL_DIR}/${pkg.mmproj}`;
  const draftFile = pkg.draft ? `${MAX_MODEL_DIR}/draft/${pkg.draft.file}` : undefined;
  const draft = draftFile && max.some((f) => f.local_path === draftFile) ? draftFile : undefined;
  return { model, mmproj, ...(draft ? { draft } : {}) };
}

/**
 * What the manifest lacks for a profile's engines to start (empty when complete). Used before a
 * profile switch stops anything.
 */
export function missingModelFiles(
  manifest: ModelManifest | null,
  profile: EngineProfile,
  pkg: GufoPackage = GUFO_MAX_PACKAGE,
): string[] {
  if (!manifest) return ['models/manifest.json (no models have been pulled)'];
  const spec = PROFILES[profile];
  const has = (pred: (f: ModelManifest['files'][number]) => boolean) => manifest.files.some(pred);
  const missing: string[] = [];
  if (spec.coreQuant) {
    if (
      !has((f) => f.role === 'core' && f.local_path.includes(`/${spec.coreQuant}/`) && f.local_path.endsWith('.gguf'))
    )
      missing.push(`core model ${CORE_REPO} ${spec.coreQuant}`);
    if (!has((f) => f.role === 'mmproj')) missing.push(`vision projector ${CORE_REPO} ${MMPROJ_FILE}`);
  }
  if (profile === 'max') {
    if (!has((f) => f.role === 'max' && f.local_path.startsWith(`${MAX_MODEL_DIR}/${pkg.quantDir}/`)))
      missing.push(`max model ${pkg.repo} ${pkg.quantDir}`);
    if (!has((f) => f.role === 'max' && f.local_path === `${MAX_MODEL_DIR}/${pkg.mmproj}`))
      missing.push(`max vision projector ${pkg.repo} ${pkg.mmproj}`);
  }
  if (spec.units.includes('ot-llm-embed') && !has((f) => f.role === 'embed'))
    missing.push(`embedding model ${EMBED_ENGINE_DEFAULTS.hfRepo}`);
  return missing;
}
