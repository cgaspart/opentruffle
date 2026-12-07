/**
 * @opentruffle/inference — talks to the engines, starts and stops their Quadlets, downloads
 * models, and hands off to frontier providers (§3.2).
 *
 * The factory signatures are fixed in @opentruffle/shared (interfaces.ts): createChatEngine,
 * createEmbedEngine, createSupervisor, createModelRegistry, createFrontier. Each factory also
 * accepts the extra options of its concrete implementation.
 */
import type {
  CreateChatEngine,
  CreateEmbedEngine,
  CreateModelRegistry,
  CreateSupervisor,
  InferenceDeps,
} from '@opentruffle/shared';
import { createEmbedEngineClient, type EmbedEngineOptions } from './embed.js';
import { createGufoEngine, type GufoEngineOptions } from './gufo.js';
import { createLlamaCppEngine, type LlamaCppEngineOptions } from './llamacpp.js';
import { PROFILES } from './profiles.js';
import { createModelRegistryControl, type RegistryOptions } from './registry.js';
import { createSupervisorControl, type SupervisorOptions } from './supervisor.js';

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
  loraArgs,
  parsePrometheus,
  shellJoin,
  shellSplit,
  slotFilename,
  toContainerAdapterPath,
} from './llamacpp.js';
export {
  CORE_MODEL_DIR,
  CORE_REPO,
  type CoreQuant,
  chatEngineUrl,
  coreModelFiles,
  DEFAULT_REVISIONS,
  DREAM_BASE_REPO,
  firstGgufSplit,
  GTT_BUDGET_BYTES,
  type ModelSource,
  modelSourcesFor,
  PROFILES,
  type ProfileSpec,
  profileSpec,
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
  AdmissionError,
  type CommandRunner,
  createFakeSupervisor,
  createSupervisorControl,
  type EngineProbe,
  execRunner,
  type FakeSupervisor,
  type FakeSupervisorCall,
  formatScales,
  mapActiveState,
  parseScales,
  parseSystemctlShow,
  parseUnixTimestamp,
  type SupervisorControl,
  SupervisorError,
  type SupervisorOptions,
} from './supervisor.js';

/**
 * Chat engine for the configured profile: llama-server for `standard`/`lean`, Gufo for
 * `turbo`/`max`. `baseUrl` is usually `chatEngineUrl(config)`.
 */
export const createChatEngine = ((
  deps: InferenceDeps & { baseUrl: string; model?: string } & Partial<LlamaCppEngineOptions & GufoEngineOptions>,
) =>
  PROFILES[deps.config.profile].engine === 'gufo'
    ? createGufoEngine(deps)
    : createLlamaCppEngine(deps)) satisfies CreateChatEngine;

export const createEmbedEngine = ((
  deps: InferenceDeps & { baseUrl: string; dim?: number } & Partial<EmbedEngineOptions>,
) => createEmbedEngineClient(deps)) satisfies CreateEmbedEngine;

export const createSupervisor = ((deps: SupervisorOptions) => createSupervisorControl(deps)) satisfies CreateSupervisor;

export const createModelRegistry = ((deps: RegistryOptions) =>
  createModelRegistryControl(deps)) satisfies CreateModelRegistry;
