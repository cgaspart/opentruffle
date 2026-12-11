import { z } from 'zod';
import { JSONSchema, Timestamp } from './common.js';
import { EngineProfile, EngineUnit } from './config.js';

/** Engine slot ids (§2.4): 0 Main, 1 Bulletin, 2 side/card, 3 workers. */
export const SlotId = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);
export type SlotId = z.infer<typeof SlotId>;

// ---------------------------------------------------------------------------
// Chat (OpenAI-compatible message shapes as served by llama-server and Gufo)
// ---------------------------------------------------------------------------

export const ContentPart = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('image_url'),
    image_url: z.object({ url: z.string(), detail: z.enum(['auto', 'low', 'high']).optional() }),
  }),
]);
export type ContentPart = z.infer<typeof ContentPart>;

export const ToolCall = z.object({
  id: z.string(),
  type: z.literal('function').default('function'),
  function: z.object({ name: z.string(), arguments: z.string() }),
});
export type ToolCall = z.infer<typeof ToolCall>;

export const SystemChatMessage = z.object({ role: z.literal('system'), content: z.string() });
export const UserChatMessage = z.object({
  role: z.literal('user'),
  content: z.union([z.string(), z.array(ContentPart)]),
  name: z.string().optional(),
});
/** An assistant turn: text and/or tool calls, plus the reasoning trace llama-server returns separately. */
export const AssistantChatMessage = z.object({
  role: z.literal('assistant'),
  content: z.string().nullable(),
  reasoning_content: z.string().optional(),
  tool_calls: z.array(ToolCall).optional(),
});
export type AssistantChatMessage = z.infer<typeof AssistantChatMessage>;
export const ToolChatMessage = z.object({
  role: z.literal('tool'),
  content: z.string(),
  tool_call_id: z.string(),
  name: z.string().optional(),
});

export const ChatMessage = z.discriminatedUnion('role', [
  SystemChatMessage,
  UserChatMessage,
  AssistantChatMessage,
  ToolChatMessage,
]);
export type ChatMessage = z.infer<typeof ChatMessage>;

export const ToolSpec = z.object({
  type: z.literal('function'),
  function: z.object({ name: z.string(), description: z.string(), parameters: JSONSchema }),
});
export type ToolSpec = z.infer<typeof ToolSpec>;

export const ResponseFormat = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }),
  z.object({ type: z.literal('json_object') }),
  z.object({
    type: z.literal('json_schema'),
    json_schema: z.object({ name: z.string(), schema: JSONSchema, strict: z.boolean().optional() }),
  }),
]);
export type ResponseFormat = z.infer<typeof ResponseFormat>;

export const ReasoningEffort = z.enum(['off', 'low', 'medium', 'high']);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

export const ChatRequest = z.object({
  messages: z.array(ChatMessage),
  tools: z.array(ToolSpec).optional(),
  tool_choice: z
    .union([
      z.enum(['auto', 'none', 'required']),
      z.object({ type: z.literal('function'), function: z.object({ name: z.string() }) }),
    ])
    .optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  top_k: z.number().int().optional(),
  max_tokens: z.number().int().positive().optional(),
  stop: z.array(z.string()).optional(),
  seed: z.number().int().optional(),
  reasoning: z.object({ effort: ReasoningEffort }).optional(),
  response_format: ResponseFormat.optional(),
  /** llama-server: reuse the prompt cache (default true). */
  cache_prompt: z.boolean().optional(),
  /** Gufo: false keeps this request out of the disk cache (default true). */
  cache_persist: z.boolean().optional(),
  /** llama-server per-request LoRA scales (overrides the global scales). */
  lora: z.array(z.object({ id: z.number().int(), scale: z.number() })).optional(),
  /** Request top-k logprobs (Dream eval/generation helpers). */
  logprobs: z.boolean().optional(),
  top_logprobs: z.number().int().optional(),
  model: z.string().optional(),
});
export type ChatRequest = z.infer<typeof ChatRequest>;

export const Usage = z.object({
  prompt_tokens: z.number().int(),
  completion_tokens: z.number().int(),
  cached_tokens: z.number().int().optional(),
  prefill_ms: z.number().optional(),
  decode_ms: z.number().optional(),
});
export type Usage = z.infer<typeof Usage>;

export const FinishReason = z.enum(['stop', 'length', 'tool_calls', 'abort', 'error']);
export type FinishReason = z.infer<typeof FinishReason>;

/** Normalised streaming chunk emitted by every ChatEngine. */
export const ChatChunk = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), delta: z.string() }),
  z.object({ type: z.literal('thinking'), delta: z.string() }),
  z.object({
    type: z.literal('tool_call_delta'),
    index: z.number().int(),
    id: z.string().optional(),
    name: z.string().optional(),
    args_delta: z.string(),
  }),
  /** A complete tool call, emitted once its arguments have fully streamed. */
  z.object({ type: z.literal('tool_call'), index: z.number().int(), call: ToolCall }),
  z.object({ type: z.literal('usage'), usage: Usage }),
  z.object({ type: z.literal('done'), finish_reason: FinishReason }),
]);
export type ChatChunk = z.infer<typeof ChatChunk>;

export const ChatResult = z.object({
  text: z.string(),
  thinking: z.string().optional(),
  tool_calls: z.array(ToolCall),
  finish_reason: FinishReason,
  usage: Usage.optional(),
  /** Parsed JSON when response_format was json_schema/json_object. */
  json: z.unknown().optional(),
});
export type ChatResult = z.infer<typeof ChatResult>;

// ---------------------------------------------------------------------------
// Engines and supervisor
// ---------------------------------------------------------------------------

export const EngineHealth = z.object({
  status: z.enum(['ok', 'loading', 'error', 'down']),
  detail: z.string().optional(),
  checked_at: Timestamp,
});
export type EngineHealth = z.infer<typeof EngineHealth>;

export const EngineArgs = z.object({
  /** Extra CLI args appended to the engine command (OT_LORA_ARGS etc.). */
  extra: z.array(z.string()).optional(),
  ctx_total: z.number().int().optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type EngineArgs = z.infer<typeof EngineArgs>;

export const SlotState = z.object({
  id: SlotId,
  busy: z.boolean(),
  thread_id: z.number().int().nullable().optional(),
  run_id: z.string().nullable().optional(),
  n_ctx: z.number().int().optional(),
  n_past: z.number().int().optional(),
});
export type SlotState = z.infer<typeof SlotState>;

export const EngineStatus = z.object({
  unit: EngineUnit,
  state: z.enum(['active', 'activating', 'inactive', 'failed', 'unknown']),
  health: EngineHealth.optional(),
  since: Timestamp.optional(),
  tok_s: z.object({ prefill: z.number(), decode: z.number() }).partial().optional(),
  slots: z.array(SlotState).optional(),
  adapters: z.array(z.object({ id: z.number().int(), path: z.string(), scale: z.number() })).optional(),
});
export type EngineStatus = z.infer<typeof EngineStatus>;

export const LoraAdapterScale = z.object({ id: z.number().int(), scale: z.number() });
export type LoraAdapterScale = z.infer<typeof LoraAdapterScale>;

// ---------------------------------------------------------------------------
// Model registry (§2.5)
// ---------------------------------------------------------------------------

export const ModelRole = z.enum(['core', 'mmproj', 'core_hf', 'embed', 'stt', 'vad', 'tts', 'max']);
export type ModelRole = z.infer<typeof ModelRole>;

export const ModelFile = z.object({
  role: ModelRole,
  repo: z.string(),
  revision: z.string(),
  path: z.string(),
  local_path: z.string(),
  sha256: z.string(),
  bytes: z.number().int(),
});
export type ModelFile = z.infer<typeof ModelFile>;

export const ModelManifest = z.object({
  version: z.literal(1),
  profile: EngineProfile,
  files: z.array(ModelFile),
  updated_at: Timestamp,
});
export type ModelManifest = z.infer<typeof ModelManifest>;

export const PullProgress = z.object({
  file: z.string(),
  bytes_done: z.number().int(),
  bytes_total: z.number().int(),
  phase: z.enum(['resolving', 'downloading', 'verifying', 'done', 'error']),
  error: z.string().optional(),
});
export type PullProgress = z.infer<typeof PullProgress>;

// ---------------------------------------------------------------------------
// Frontier handoff (§1.5 A20)
// ---------------------------------------------------------------------------

export const FrontierProvider = z.enum(['anthropic', 'openai']);
export type FrontierProvider = z.infer<typeof FrontierProvider>;

export const FrontierRequest = z.object({
  prompt: z.string(),
  include_node_ids: z.array(z.number().int()).optional(),
});
export type FrontierRequest = z.infer<typeof FrontierRequest>;

// ---------------------------------------------------------------------------
// OpenAI-compatible surface (/v1, /if2/v1) — proxied, so kept loose (§3.4)
// ---------------------------------------------------------------------------

export const OpenAIChatCompletionRequest = z.looseObject({
  model: z.string().optional(),
  messages: z.array(z.looseObject({ role: z.string() })),
  stream: z.boolean().optional(),
  tools: z.array(z.unknown()).optional(),
  /** `/if2/v1` extension, mapped to the reasoning effort. */
  reasoning: z.object({ enabled: z.boolean() }).optional(),
});
export type OpenAIChatCompletionRequest = z.infer<typeof OpenAIChatCompletionRequest>;

export const OpenAIEmbeddingsRequest = z.looseObject({
  model: z.string().optional(),
  input: z.union([z.string(), z.array(z.string())]),
  encoding_format: z.enum(['float', 'base64']).optional(),
});
export type OpenAIEmbeddingsRequest = z.infer<typeof OpenAIEmbeddingsRequest>;

export const OpenAIEmbeddingsResponse = z.object({
  object: z.literal('list'),
  data: z.array(z.object({ object: z.literal('embedding'), index: z.number().int(), embedding: z.array(z.number()) })),
  model: z.string(),
  usage: z.object({ prompt_tokens: z.number().int(), total_tokens: z.number().int() }),
});
export type OpenAIEmbeddingsResponse = z.infer<typeof OpenAIEmbeddingsResponse>;

export const OpenAIModelsResponse = z.object({
  object: z.literal('list'),
  data: z.array(
    z.object({ id: z.string(), object: z.literal('model'), created: z.number().int(), owned_by: z.string() }),
  ),
});
export type OpenAIModelsResponse = z.infer<typeof OpenAIModelsResponse>;
