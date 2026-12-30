/**
 * @opentruffle/inference — talks to the engines, starts and stops their Quadlets, downloads
 * models, and hands off to frontier providers (§3.2).
 *
 * The factory signatures are fixed in @opentruffle/shared (interfaces.ts): createChatEngine,
 * createEmbedEngine, createSupervisor, createModelRegistry, createFrontier. Each factory also
 * accepts the extra options of its concrete implementation.
 */
import type {
  ChatEngine,
  CreateChatEngine,
  CreateEmbedEngine,
  CreateModelRegistry,
  CreateSupervisor,
  EngineProfile,
  InferenceDeps,
} from '@opentruffle/shared';
import { createEmbedEngineClient, type EmbedEngineOptions } from './embed.js';
import { createGufoEngine, GUFO_MODELS, type GufoEngineOptions } from './gufo.js';
import { createLlamaCppEngine, type LlamaCppEngineOptions } from './llamacpp.js';
import { PROFILES } from './profiles.js';
import { createModelRegistryControl, type RegistryOptions } from './registry.js';
import { createSupervisorControl, type SupervisorOptions } from './supervisor.js';

export { chatFirst } from './chat-first.js';
export {
  type CustomModelCatalogOptions,
  CustomModelError,
  createCustomModelCatalog,
  normalizeModelSearchQuery,
  parseQuantization,
} from './custom-models.js';
export {
  createEmbedEngineClient,
  decodeBase64Embedding,
  type EmbedEngineClient,
  type EmbedEngineOptions,
} from './embed.js';
export {
  baseRequestBody,
  collectChat,
  createOpenAIChatEngine,
  createOpenAICompatClient,
  EngineError,
  type EngineErrorCode,
  type EngineFlavor,
  engineFetch,
  errorCode,
  isConnectFailure,
  joinUrl,
  mapFinish,
  mapUsage,
  type OpenAICompatClient,
  type OpenAIEngineOptions,
  openAIFlavor,
  parseJsonAnswer,
  readSse,
} from './engine-openai.js';
export {
  ASK_FRONTIER_TOOL,
  createFrontier,
  createFrontierClient,
  DEFAULT_FRONTIER_MODELS,
  FRONTIER_SECRET_KEYS,
  type FrontierAnswer,
  type FrontierClientControl,
  FrontierError,
  type FrontierErrorCode,
  type FrontierOptions,
  type FrontierToolDeps,
  frontierPrompt,
  frontierTools,
} from './frontier.js';
export {
  createGufoEngine,
  GUFO_MODELS,
  type GufoEngine,
  type GufoEngineOptions,
  gufoEnv,
  gufoFlavor,
  WEIGHT_UPDATES_REQUIRE_STANDARD,
} from './gufo.js';
export {
  ADAPTER_ORDER,
  type AdapterPaths,
  CONTAINER_PATHS,
  type CoreArgsInput,
  chatTemplateKwargs,
  coreEngineArgs,
  createLlamaCppEngine,
  type EmbedArgsInput,
  embedEngineArgs,
  initialAdapterScales,
  type LlamaCppEngine,
  type LlamaCppEngineOptions,
  llamaCppFlavor,
  llamaCppSchema,
  loraArgs,
  parsePrometheus,
  type RerankArgsInput,
  rerankEngineArgs,
  shellJoin,
  shellSplit,
  slotFilename,
  toContainerAdapterPath,
} from './llamacpp.js';
export {
  createLongContextEngine,
  LONG_CONTEXT_TOKENS,
  type LongContextEngine,
  LongContextError,
  type LongContextOptions,
  type LongContextPhase,
  longContextArgs,
} from './long-context.js';
export {
  CORE_KV_BYTES_PER_TOKEN,
  CORE_MODEL_DIR,
  CORE_REPO,
  type CoreQuant,
  chatEngineUrl,
  coreModelFiles,
  DEFAULT_ASSET_DIGESTS,
  DEFAULT_REVISIONS,
  DREAM_BASE_REPO,
  extraKvBytes,
  firstGgufSplit,
  GTT_BUDGET_BYTES,
  GUFO_MAX_PACKAGE,
  type GufoPackage,
  gufoModelFiles,
  MAX_DRAFT_REPO,
  MAX_MODEL_DIR,
  MAX_REPO,
  type ModelSource,
  type ModelSourceOptions,
  missingModelFiles,
  modelSourcesFor,
  PROFILES,
  type ProfileSpec,
  profileSpec,
  TURBO_DRAFT_FILE,
  TURBO_DRAFT_REPO,
} from './profiles.js';
export {
  createModelRegistryControl,
  globToRegExp,
  type ModelRegistryControl,
  type PullOptions,
  RegistryError,
  type RegistryOptions,
  tarExtract,
} from './registry.js';
export {
  createRerankEngine,
  createRerankEngineClient,
  type RerankEngineClient,
  type RerankEngineOptions,
} from './rerank.js';
export {
  AdmissionError,
  type CommandRunner,
  createFakeSupervisor,
  createSupervisorControl,
  type EngineProbe,
  execRunner,
  type FakeSupervisor,
  type FakeSupervisorCall,
  formatScales,
  httpHealthProbe,
  mapActiveState,
  parseScales,
  parseSystemctlShow,
  parseUnixTimestamp,
  StartCancelledError,
  type SupervisorControl,
  SupervisorError,
  type SupervisorOptions,
} from './supervisor.js';

export interface ChatEngineFactoryOptions
  extends InferenceDeps,
    Partial<Omit<LlamaCppEngineOptions & GufoEngineOptions, keyof InferenceDeps | 'baseUrl'>> {
  /**
   * Base URL of the engine. Used as-is when `profile` is not given (a fixed engine, e.g. tests or
   * `ot doctor` against one URL). With `profile` it is ignored and the URL follows the profile.
   */
  baseUrl: string;
  model?: string;
  /**
   * The profile the engines currently run, read on every call (e.g. `() => supervisor.profile()`).
   * When set, the engine follows profile switches: llama-server at `engineUrls.core` for
   * standard/lean, Gufo at `engineUrls.gufo` for turbo/max.
   */
  profile?: () => EngineProfile;
  /** Engine URLs used with `profile` (default config.engines.core_url / gufo_url). */
  engineUrls?: { core?: string; gufo?: string };
}

/**
 * Chat engine for the active profile: llama-server for `standard`/`lean`, Gufo for `turbo`/`max`.
 * Without `profile` the flavour comes from config.profile and the URL from `baseUrl` (usually
 * `chatEngineUrl(config)`); with `profile` every call resolves the flavour and URL afresh, so
 * existing engines keep working across `PUT /system/profile` (contract gap: CreateChatEngine has
 * no profile source, so this is an extra option of this implementation).
 */
export const createChatEngine = ((deps: ChatEngineFactoryOptions): ChatEngine => {
  const getProfile = deps.profile;
  if (!getProfile) {
    return PROFILES[deps.config.profile].engine === 'gufo' ? createGufoEngine(deps) : createLlamaCppEngine(deps);
  }
  const { profile: _profile, engineUrls, ...rest } = deps;
  let llama: ChatEngine | undefined;
  const gufo: Partial<Record<EngineProfile, ChatEngine>> = {};
  const current = (): ChatEngine => {
    const profile = getProfile();
    if (PROFILES[profile].engine === 'gufo') {
      const baseUrl = engineUrls?.gufo ?? deps.config.engines.gufo_url;
      const model = deps.model ?? GUFO_MODELS[profile];
      gufo[profile] ??= createGufoEngine({ ...rest, ...(model ? { model } : {}), baseUrl });
      return gufo[profile];
    }
    llama ??= createLlamaCppEngine({ ...rest, baseUrl: engineUrls?.core ?? deps.config.engines.core_url });
    return llama;
  };
  return {
    chat: (req, o) => current().chat(req, o),
    complete: (req, o) => current().complete(req, o),
    saveSlot: (slot, name) => current().saveSlot(slot, name),
    restoreSlot: (slot, name) => current().restoreSlot(slot, name),
    setAdapterScales: (scales) => current().setAdapterScales(scales),
    health: () => current().health(),
  };
}) satisfies CreateChatEngine;

export const createEmbedEngine = ((
  deps: InferenceDeps & { baseUrl: string; dim?: number } & Partial<EmbedEngineOptions>,
) => createEmbedEngineClient(deps)) satisfies CreateEmbedEngine;

export const createSupervisor = ((deps: SupervisorOptions) => createSupervisorControl(deps)) satisfies CreateSupervisor;

export const createModelRegistry = ((deps: RegistryOptions) =>
  createModelRegistryControl(deps)) satisfies CreateModelRegistry;
