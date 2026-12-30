import { z } from 'zod';
import { Id, JsonObject, NodeId, Sha256, ThreadId, Timestamp } from './common.js';
import { ChatReasoningEffort } from './config.js';
import { SlotId } from './inference.js';
import { SenderOrigin, ServerTaskKind, ServerTaskStatus } from './server-tasks.js';

// ---------------------------------------------------------------------------
// Threads (§1.2, §3.3 threads)
// ---------------------------------------------------------------------------

export const ThreadKind = z.enum(['main', 'side', 'card', 'bulletin', 'system', 'automation', 'meeting', 'private']);
export type ThreadKind = z.infer<typeof ThreadKind>;

export const Thread = z.object({
  id: ThreadId,
  kind: ThreadKind,
  title: z.string().nullable(),
  parent_thread_id: ThreadId.nullable(),
  parent_node_id: NodeId.nullable(),
  card_id: Id.nullable(),
  hidden: z.boolean(),
  last_read_node_id: NodeId.nullable(),
  latest_node_id: NodeId.nullable(),
  /** Derived: assistant nodes after last_read_node_id (not a column). */
  unread_count: z.number().int().nonnegative(),
  slot_hint: SlotId.nullable(),
  /** Derived: whether a run is currently active on this thread. */
  running: z.boolean().optional(),
  /** Derived: `unread_count > 0`. Absent from older cores. */
  has_unread: z.boolean().optional(),
  /**
   * The conversation backend: always `NODE` (the node store); what the thread is for is `kind`.
   * Absent from older cores.
   */
  thread_kind: z.literal('NODE').optional(),
  created_at: Timestamp,
  updated_at: Timestamp,
});
export type Thread = z.infer<typeof Thread>;

/** `Thread.thread_kind` of every thread (the node-store backend; there is no other). */
export const THREAD_KIND_NODE = 'NODE' as const;

/**
 * AgentApi.createThread input. Packages create threads only through this (never by writing the
 * agent's `threads` table): card threads (`card_id`, H4), transient side threads (Map query,
 * usually `hidden`), meeting threads and automation threads.
 */
export const ThreadCreate = z.object({
  kind: ThreadKind.exclude(['main', 'bulletin', 'system', 'private']),
  title: z.string().max(200).optional(),
  parent_thread_id: ThreadId.optional(),
  parent_node_id: NodeId.optional(),
  card_id: Id.optional(),
  hidden: z.boolean().optional(),
});
export type ThreadCreate = z.input<typeof ThreadCreate>;

/**
 * `POST /threads/:id/reset` (`ot convo reset [--hard]`, D9). Soft: appends a reset boundary so the
 * next run starts from an empty active context (prefix + new turns); history stays stored and
 * searchable. Hard: additionally deletes the thread's nodes, runs and their chunks.
 */
export const ThreadReset = z.object({ hard: z.boolean().default(false) });
export type ThreadReset = z.input<typeof ThreadReset>;

// ---------------------------------------------------------------------------
// Runs (§4.1, §3.3 runs/run_steps)
// ---------------------------------------------------------------------------

export const RunTrigger = z.enum(['user', 'card', 'schedule', 'proactive', 'worker', 'dream', 'api']);
export type RunTrigger = z.infer<typeof RunTrigger>;

export const RunStatus = z.enum([
  'queued',
  'running',
  'ok',
  'error',
  'interaction_required',
  'interrupted',
  'timeout',
  'fence_lost',
]);
export type RunStatus = z.infer<typeof RunStatus>;

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['ok', 'error', 'interrupted', 'timeout', 'fence_lost'];

export const RunMetrics = z.object({
  steps: z.number().int().optional(),
  tool_calls: z.number().int().optional(),
  prompt_tokens: z.number().int().optional(),
  completion_tokens: z.number().int().optional(),
  cached_tokens: z.number().int().optional(),
  ttft_ms: z.number().optional(),
  prefill_ms: z.number().optional(),
  decode_ms: z.number().optional(),
  wall_ms: z.number().optional(),
});
export type RunMetrics = z.infer<typeof RunMetrics>;

export const Run = z.object({
  id: Id,
  thread_id: ThreadId,
  trigger: RunTrigger,
  status: RunStatus,
  slot: SlotId.nullable(),
  adapter_id: Id.nullable(),
  started_at: Timestamp.nullable(),
  ended_at: Timestamp.nullable(),
  error: z.string().nullable(),
  metrics: RunMetrics.nullable(),
});
export type Run = z.infer<typeof Run>;

/** `run_steps.manifest`: exactly what the context assembler included (§4.4). Dream rebuilds prompts from it. */
export const RunStepManifest = z.object({
  prompt_hash: z.string(),
  insights_asof: Timestamp,
  summary_ids: z.array(NodeId),
  node_ids: z.array(NodeId),
  memory_ids: z.array(Id),
  /**
   * sha256 of the canonical JSON `tools` array sent to the engine. The agent persists the body by
   * hash (table `toolsets(hash, body, created_at)` in its 01xx range, like `prompt_versions`), so
   * AgentApi.reconstructPrompt can recover the exact tool specs.
   */
  toolset_hash: z.string(),
  /** Context nodes appended after the user message (bulletin digest, recall). */
  context_node_ids: z.array(NodeId).optional(),
  custom_instructions_hash: z.string().optional(),
  profile_ids: z.array(Id).optional(),
  adapter_id: Id.nullable().optional(),
});
export type RunStepManifest = z.infer<typeof RunStepManifest>;

export const RunStep = z.object({
  run_id: Id,
  step: z.number().int().nonnegative(),
  manifest: RunStepManifest,
  completion_node_id: NodeId.nullable(),
});
export type RunStep = z.infer<typeof RunStep>;

// ---------------------------------------------------------------------------
// Nodes: the global store (§3.3 nodes)
// ---------------------------------------------------------------------------

export const NodeRole = z.enum(['user', 'assistant', 'tool', 'context', 'system', 'event']);
export type NodeRole = z.infer<typeof NodeRole>;

export const NodeKind = z.enum([
  'message',
  'thinking',
  'tool_call',
  'tool_result',
  'summary',
  'context_item',
  'action',
  'card_ref',
  'approval',
  'meeting',
  'lesson_ref',
]);
export type NodeKind = z.infer<typeof NodeKind>;

/** `nodes.status`: in-progress nodes are 'streaming'; run outcomes otherwise. */
export const NodeStatus = z.enum(['ok', 'streaming', 'error', 'interrupted', 'timeout', 'fence_lost', 'pending']);
export type NodeStatus = z.infer<typeof NodeStatus>;

/** Source citation shown in the "Sources" chip (§1.2 C6). */
export const Citation = z.object({
  /** e.g. 'node' | 'memory' | 'context_item' | 'attachment' | 'web'. */
  owner_type: z.string(),
  owner_id: z.string(),
  node_id: NodeId.optional(),
  thread_id: ThreadId.optional(),
  quote: z.string().optional(),
  title: z.string().optional(),
  uri: z.string().optional(),
  app_id: z.string().optional(),
  occurred_at: Timestamp.optional(),
});
export type Citation = z.infer<typeof Citation>;

export const LinkPreview = z.object({
  url: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  image_url: z.string().optional(),
  site_name: z.string().optional(),
});
export type LinkPreview = z.infer<typeof LinkPreview>;

/** Typed `nodes.data` payloads, keyed by node kind. Stored as JSON TEXT. */
export const MessageNodeData = z.object({
  citations: z.array(Citation).optional(),
  link_previews: z.array(LinkPreview).optional(),
  voice: z.boolean().optional(),
  mode: z.enum(['send', 'queue', 'steer']).optional(),
  /** Draft-edit tracking for Dream voice lessons (§4.7.2 step 4). */
  edited_from_node_id: NodeId.optional(),
  /** Server-captured authenticated origin of a user message (never client-supplied). */
  sender_origin: SenderOrigin.optional(),
});
export const ToolCallNodeData = z.object({
  tool_call_id: z.string(),
  name: z.string(),
  args: z.unknown(),
  app_id: z.string().optional(),
  connection_id: z.string().optional(),
});
export const ToolResultNodeData = z.object({
  tool_call_id: z.string(),
  name: z.string(),
  result: z.unknown(),
  is_error: z.boolean().default(false),
  duration_ms: z.number().optional(),
});
// ---------------------------------------------------------------------------
// Pending user actions (§1.2 C5: "setup, OAuth and action nodes set pending_user_response; it
// tells you in Convo when an app needs sign-in"). A prompt is an `action` node (role `event`)
// whose data carries `user_action`, with `pending_user_response` set until it is resolved. A tool
// asks for one by returning `data.user_action` (USER_ACTION_KEY) on its ToolResult (apps'
// `app_install`, and app tools whose connection needs a new sign-in); apps reports how install
// sessions end through UserActionsPort (interfaces.ts), wired by the composition root.
// ---------------------------------------------------------------------------

/** Key of the request on a tool result's `data` and on the action node's `data`. */
export const USER_ACTION_KEY = 'user_action';

/**
 * Non-JSON-serializable provenance tag attached ONLY by trusted in-process producers
 * (`app_install`, `signInResult`/`withSignInPrompt`, and `UserActions.runCall`). Because
 * `JSON.parse()` cannot synthesize a Symbol property, untrusted MCP servers, app containers,
 * sandbox Python tools, and raw connector payloads cannot forge an inline Convo user action.
 */
export const TRUSTED_USER_ACTION = Symbol.for('opentruffle.trustedUserAction');

/** `setup`: an app install waits for the user (form, files, welcome); `oauth`: a sign-in. */
export const UserActionType = z.enum(['setup', 'oauth']);
export type UserActionType = z.infer<typeof UserActionType>;

/** What a tool result asks the user to do (`ToolResult.data.user_action`). */
export const UserActionRequest = z.object({
  type: UserActionType,
  app_id: z.string().min(1),
  app_name: z.string().min(1),
  /** The connection being set up or signed in again. */
  connection_id: z.string().min(1).nullable().default(null),
  /** The install session waiting for the user (`GET /apps/install/:session`); null for a sign-in. */
  install_session_id: z.string().min(1).nullable().default(null),
  /** InstallPrompt type the session waits on (form, oauth, device_code, browser_login, files). */
  prompt_type: z.string().nullable().default(null),
  /** What `app_install` was asked to install, so a client can start over after the session expired. */
  source: z.string().min(1).optional(),
  title: z.string().min(1).max(200),
  detail: z.string().max(2000).optional(),
});
export type UserActionRequest = z.input<typeof UserActionRequest>;
export type UserActionRequestParsed = z.infer<typeof UserActionRequest>;

export const UserActionState = z.enum(['pending', 'done', 'cancelled', 'error', 'superseded']);
export type UserActionState = z.infer<typeof UserActionState>;

/** `data.user_action` as stored on the action node. */
export const UserActionData = UserActionRequest.extend({
  state: UserActionState,
  resolved_at: z.number().int().optional(),
  error: z.string().optional(),
});
export type UserActionData = z.infer<typeof UserActionData>;

/** The request a tool result's `data` carries, or null (absent or malformed). */
export function userActionRequestOf(data: unknown): UserActionRequestParsed | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const raw = (data as Record<string, unknown>)[USER_ACTION_KEY];
  if (raw === undefined) return null;
  const p = UserActionRequest.safeParse(raw);
  return p.success ? p.data : null;
}

/**
 * Attach a trusted user-action request onto a tool result's `data` object using both the
 * serializable `USER_ACTION_KEY` and the non-forgeable `TRUSTED_USER_ACTION` symbol.
 */
export function markTrustedUserAction<T extends Record<string, unknown>>(data: T, req: UserActionRequest): T {
  const parsed = UserActionRequest.parse(req);
  const out = { ...data, [USER_ACTION_KEY]: parsed };
  Object.defineProperty(out, TRUSTED_USER_ACTION, {
    value: parsed,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return out;
}

/**
 * Extract a user-action request ONLY when it carries the in-process `TRUSTED_USER_ACTION` symbol.
 * Use this in `RunManager` / `UserActions` so untrusted MCP/app/sandbox tool outputs cannot spoof
 * inline setup/sign-in prompts.
 */
export function trustedUserActionRequestOf(data: unknown): UserActionRequestParsed | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const raw = (data as Record<PropertyKey, unknown>)[TRUSTED_USER_ACTION];
  if (raw === undefined) return null;
  const p = UserActionRequest.safeParse(raw);
  return p.success ? p.data : null;
}

/** Strip any untrusted `user_action` property from an external tool's JSON `data` object. */
export function stripUntrustedUserAction(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  if (!(USER_ACTION_KEY in data) && !(TRUSTED_USER_ACTION in data)) return data;
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (k !== USER_ACTION_KEY) copy[k] = v;
  }
  return copy;
}

export const ActionNodeData = z.object({
  label: z.string(),
  status: z.enum(['running', 'ok', 'error']),
  tool: z.string().optional(),
  tool_call_id: z.string().optional(),
  progress: z.string().optional(),
  /** Set on a setup or sign-in prompt (see USER_ACTION_KEY). */
  user_action: UserActionData.optional(),
});
export const ApprovalState = z.enum(['pending', 'approved', 'rejected', 'expired']);
export type ApprovalState = z.infer<typeof ApprovalState>;

/**
 * An approval node (role `event`, see NODE_ROLE_BY_KIND). The agent mirrors the approval's
 * decision onto the node (`state`, `note`) and clears `pending_user_response`, so a client that
 * loaded the node cold knows the outcome without the approval itself (`GET /approvals/:id` has
 * the full record).
 */
export const ApprovalNodeData = z.object({
  approval_id: Id,
  /** Mirrors Approval.state; absent on nodes written before decisions were mirrored. */
  state: ApprovalState.optional(),
  tool: z.string().optional(),
  tool_call_id: z.string().optional(),
  /** Decision note (on reject). */
  note: z.string().optional(),
  /** Trigger of an approval raised outside a run (AgentApi.callTool). */
  trigger: RunTrigger.optional(),
});
export const CardRefNodeData = z.object({ card_id: Id });
export const SummaryNodeData = z.object({
  level: z.number().int().min(1),
  covered_summary_ids: z.array(NodeId).optional(),
});
/**
 * Known `ContextItemNodeData.purpose` values. The field stays an open string (apps and older
 * producers write others); these are the ones clients render specially.
 */
export const CONTEXT_PURPOSES = [
  'bulletin_digest',
  'recall',
  'card_seed',
  'context_message',
  'onboarding',
  'meeting_transcript',
  'long_job',
  'server_task',
] as const;
export type ContextPurpose = (typeof CONTEXT_PURPOSES)[number];

export const ContextItemNodeData = z.object({
  context_item_id: Id.optional(),
  app_id: z.string().optional(),
  /** One of CONTEXT_PURPOSES, or a producer's own value. */
  purpose: z.string().optional(),
  from_thread_id: ThreadId.optional(),
  /** `purpose: 'meeting_transcript'`: the meeting and the audio span (ms from its start) the text covers. */
  meeting_id: Id.optional(),
  from_ms: z.number().int().nonnegative().optional(),
  to_ms: z.number().int().nonnegative().optional(),
  /** `purpose: 'long_job'`: the job whose answer (or failure) the node holds (`GET /long-jobs/:id`). */
  long_job_id: Id.optional(),
  /** `purpose: 'long_job'`: the job's title. */
  title: z.string().optional(),
  /** `purpose: 'long_job'`: how the job ended. */
  status: z.enum(['done', 'failed']).optional(),
  /** `purpose: 'long_job'`: 'slot' (a normal context) or 'long' (the long-context mode). */
  mode: z.enum(['slot', 'long']).optional(),
  /** `purpose: 'long_job'`: estimated prompt size. */
  input_tokens: z.number().int().nonnegative().optional(),
  /** `purpose: 'server_task'`: the background server task this Convo card follows. */
  server_task_id: Id.optional(),
  server_task_status: ServerTaskStatus.optional(),
  server_task_kind: ServerTaskKind.optional(),
});
export const MeetingNodeData = z.object({ meeting_id: Id });
export const LessonRefNodeData = z.object({ lesson_id: Id, dream_id: Id.optional() });
export type MessageNodeData = z.infer<typeof MessageNodeData>;
export type ToolCallNodeData = z.infer<typeof ToolCallNodeData>;
export type ToolResultNodeData = z.infer<typeof ToolResultNodeData>;
export type ActionNodeData = z.infer<typeof ActionNodeData>;
export type ApprovalNodeData = z.infer<typeof ApprovalNodeData>;
export type CardRefNodeData = z.infer<typeof CardRefNodeData>;
export type SummaryNodeData = z.infer<typeof SummaryNodeData>;
export type ContextItemNodeData = z.infer<typeof ContextItemNodeData>;
export type MeetingNodeData = z.infer<typeof MeetingNodeData>;
export type LessonRefNodeData = z.infer<typeof LessonRefNodeData>;

/**
 * The role a node of these kinds is always written with. A run's action chips and approval
 * requests are `event` nodes (not `assistant`): they belong to the run's turn (`run_id`) but are
 * not model output and never enter the prompt as assistant text.
 */
export const NODE_ROLE_BY_KIND = {
  action: 'event',
  approval: 'event',
} as const satisfies Partial<Record<NodeKind, NodeRole>>;

export const NODE_DATA_BY_KIND = {
  message: MessageNodeData,
  thinking: JsonObject,
  tool_call: ToolCallNodeData,
  tool_result: ToolResultNodeData,
  summary: SummaryNodeData,
  context_item: ContextItemNodeData,
  action: ActionNodeData,
  card_ref: CardRefNodeData,
  approval: ApprovalNodeData,
  meeting: MeetingNodeData,
  lesson_ref: LessonRefNodeData,
} as const satisfies Record<NodeKind, z.ZodType>;

export const AttachmentMeta = z.object({
  id: Sha256,
  mime: z.string(),
  bytes: z.number().int().nonnegative(),
  filename: z.string().nullable(),
  caption: z.string().nullable(),
  thumb_id: Sha256.nullable(),
  created_at: Timestamp,
});
export type AttachmentMeta = z.infer<typeof AttachmentMeta>;

export const Node = z.object({
  id: NodeId,
  thread_id: ThreadId,
  run_id: Id.nullable(),
  role: NodeRole,
  kind: NodeKind,
  content: z.string(),
  data: JsonObject.nullable(),
  reply_to: NodeId.nullable(),
  status: NodeStatus,
  pending_user_response: z.boolean(),
  covers_from: NodeId.nullable(),
  covers_to: NodeId.nullable(),
  tokens: z.number().int().nullable(),
  source_app: z.string().nullable(),
  source_uri: z.string().nullable(),
  occurred_at: Timestamp.nullable(),
  created_at: Timestamp,
  attachments: z.array(AttachmentMeta).optional(),
});
export type Node = z.infer<typeof Node>;

/** Input to AgentApi.appendNode / startRun seeds. */
export const NodeDraft = z.object({
  role: NodeRole,
  kind: NodeKind,
  content: z.string().default(''),
  data: JsonObject.nullable().optional(),
  run_id: Id.nullable().optional(),
  reply_to: NodeId.nullable().optional(),
  status: NodeStatus.optional(),
  pending_user_response: z.boolean().optional(),
  covers_from: NodeId.nullable().optional(),
  covers_to: NodeId.nullable().optional(),
  tokens: z.number().int().nullable().optional(),
  source_app: z.string().nullable().optional(),
  source_uri: z.string().nullable().optional(),
  occurred_at: Timestamp.nullable().optional(),
  attachment_ids: z.array(Sha256).optional(),
});
export type NodeDraft = z.input<typeof NodeDraft>;

// ---------------------------------------------------------------------------
// Sending (§3.4 POST /threads/:id/messages)
// ---------------------------------------------------------------------------

export const SendMode = z.enum(['send', 'queue', 'steer']);
export type SendMode = z.infer<typeof SendMode>;

export const SendMessage = z.object({
  text: z.string(),
  attachment_ids: z.array(Sha256).default([]),
  reply_to: NodeId.optional(),
  mode: SendMode.default('send'),
  voice: z.boolean().optional(),
  /** How long to think about this message (default: the `reasoning_effort` setting). */
  reasoning: ChatReasoningEffort.optional(),
});
export type SendMessage = z.input<typeof SendMessage>;

// ---------------------------------------------------------------------------
// Approvals (§1.2 C15, §4.3)
// ---------------------------------------------------------------------------

export const ReviewerVerdict = z.object({ verdict: z.enum(['allow', 'escalate']), reason: z.string() });
export type ReviewerVerdict = z.infer<typeof ReviewerVerdict>;

/** Ground-truth attachment metadata hydrated for an approval (outbound email/message attachments). */
export const ApprovalAttachment = z.object({
  id: Sha256,
  /** Filename requested by the tool call (or the stored filename if not overridden). */
  filename: z.string().nullable(),
  /** Original filename recorded in the attachment store, when present. */
  stored_filename: z.string().nullable().optional(),
  mime: z.string(),
  bytes: z.number().int().nonnegative(),
  /** True when the referenced attachment id was not found in AttachmentStore. */
  missing: z.boolean().optional(),
});
export type ApprovalAttachment = z.infer<typeof ApprovalAttachment>;

export const Approval = z.object({
  id: Id,
  run_id: Id.nullable(),
  thread_id: ThreadId.nullable(),
  node_id: NodeId.nullable(),
  card_id: Id.nullable(),
  tool: z.string(),
  args: z.unknown(),
  connection_id: Id.nullable(),
  reason: z.string().nullable(),
  reviewer_verdict: ReviewerVerdict.nullable(),
  state: ApprovalState,
  created_at: Timestamp,
  decided_at: Timestamp.nullable(),
  /** Decision note supplied by the user (returned to the model on reject). */
  note: z.string().nullable().optional(),
  /** Derived metadata for any attachment IDs referenced in `args` (never truncated by UI arg slices). */
  attachments: z.array(ApprovalAttachment).optional(),
});
export type Approval = z.infer<typeof Approval>;

export const ApprovalDraft = z.object({
  tool: z.string(),
  args: z.unknown(),
  connection_id: Id.nullable().optional(),
  card_id: Id.nullable().optional(),
  reason: z.string(),
  reviewer_verdict: ReviewerVerdict.nullable().optional(),
});
export type ApprovalDraft = z.infer<typeof ApprovalDraft>;

export const ApprovalDecision = z.object({ decision: z.enum(['approve', 'reject']), note: z.string().optional() });
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;

/** `GET /approvals` filters (newest first). `ot approvals`, Home and Convo cold loads. */
export const ApprovalsQuery = z.object({
  state: ApprovalState.optional(),
  thread_id: z.coerce.number().int().optional(),
  run_id: Id.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
export type ApprovalsQuery = z.input<typeof ApprovalsQuery>;

// ---------------------------------------------------------------------------
// Search (§1.2 C13)
// ---------------------------------------------------------------------------

export const SearchHit = z.object({
  node_id: NodeId,
  thread_id: ThreadId,
  thread_title: z.string().nullable(),
  role: NodeRole,
  kind: NodeKind,
  /** FTS5 snippet containing `<mark>` highlights; everything else is escaped. */
  snippet: z.string(),
  rank: z.number(),
  created_at: Timestamp,
});
export type SearchHit = z.infer<typeof SearchHit>;

// ---------------------------------------------------------------------------
// Audit log (§4.3)
// ---------------------------------------------------------------------------

export const AuditEntry = z.object({
  id: z.number().int(),
  ts: Timestamp,
  /** 'user' | 'agent:<run_id>' | 'reviewer' | 'system' | 'app:<id>' */
  actor: z.string(),
  action: z.string(),
  target: z.string().nullable(),
  details: JsonObject.nullable(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;
