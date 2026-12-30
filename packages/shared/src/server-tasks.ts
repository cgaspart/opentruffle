import { z } from 'zod';
import { Id, JsonObject, NodeId, ThreadId, Timestamp } from './common.js';

// ---------------------------------------------------------------------------
// Server tasks with delegated sub-agents (docs/server-tasks.md).
//
// Each server request gets its own durable background task. The chat assistant
// proposes a task via `server_task_start`; core attaches the server-verified
// sender provenance and exact initiating message, inspects the machine, checks
// the owner's policy/saved rules, asks once per outcome when needed, and runs
// focused sub-agent workers through a local host boundary executor.
// ---------------------------------------------------------------------------

/**
 * Authenticated origin of a message or request captured at the server boundary.
 * Only `owner_session` and `owner_admin_key` may create, approve, steer, inspect
 * sensitive details of, or cancel server tasks.
 */
export const SenderOriginKind = z.enum(['owner_session', 'owner_admin_key', 'api_key', 'mcp', 'shortcuts', 'internal']);
export type SenderOriginKind = z.infer<typeof SenderOriginKind>;

export const SenderOrigin = z.object({
  kind: SenderOriginKind,
  actor_id: z.string().min(1).max(200),
});
export type SenderOrigin = z.infer<typeof SenderOrigin>;

export function isOwnerOrigin(origin: SenderOrigin | null | undefined): boolean {
  return origin?.kind === 'owner_session' || origin?.kind === 'owner_admin_key';
}

/** High-level server task categories. */
export const ServerTaskKind = z.enum([
  'composite',
  'model_download',
  'tailscale_setup',
  'project_work',
  'software_install',
  'custom_command',
]);
export type ServerTaskKind = z.infer<typeof ServerTaskKind>;

/** Explicit task lifecycle states (docs/server-tasks.md). */
export const SERVER_TASK_ACTIVE = [
  'queued',
  'inspecting',
  'awaiting_approval',
  'awaiting_login',
  'running',
  'verifying',
  'stopping',
] as const;

export const SERVER_TASK_TERMINAL = ['done', 'failed', 'cancelled', 'uncertain'] as const;

export const ServerTaskStatus = z.enum([...SERVER_TASK_ACTIVE, ...SERVER_TASK_TERMINAL]);
export type ServerTaskStatus = z.infer<typeof ServerTaskStatus>;

export function serverTaskOpen(t: Pick<ServerTask, 'status'>): boolean {
  return !(SERVER_TASK_TERMINAL as readonly string[]).includes(t.status);
}

/** Typed operations enforced by the local host boundary executor. */
export const ServerTaskOperationKind = z.enum([
  'inspect',
  'model_download',
  'tailscale_install',
  'tailscale_connect',
  'tailscale_serve',
  'file_edit',
  'isolated_command',
  'package_install',
  'service_manage',
  'advanced_command',
]);
export type ServerTaskOperationKind = z.infer<typeof ServerTaskOperationKind>;

/** Network impact of a planned operation or whole plan. */
export const NetworkExposure = z.enum(['none', 'outbound', 'tailnet', 'public']);
export type NetworkExposure = z.infer<typeof NetworkExposure>;

/** One concrete operation proposed in a task plan and locked into a grant. */
export const ServerTaskPlannedOp = z.object({
  op_id: z.string().min(1).max(120),
  kind: ServerTaskOperationKind,
  summary: z.string().min(1).max(400),
  target: z.string().min(1).max(1024),
  details: JsonObject.default({}),
  estimated_bytes: z.number().int().nonnegative().nullable().default(null),
  network_exposure: NetworkExposure.default('none'),
  privileged: z.boolean().default(false),
  reversible: z.boolean().default(true),
  requires_approval: z.boolean().default(true),
  /** Already true during inspection; skipped at execution without mutating host state. */
  already_satisfied: z.boolean().default(false),
});
export type ServerTaskPlannedOp = z.infer<typeof ServerTaskPlannedOp>;
export type ServerTaskPlannedOpInput = z.input<typeof ServerTaskPlannedOp>;

/** An optional add-on checkbox offered on the single approval card (e.g. Tailscale Serve). */
export const ServerTaskPlanOption = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(200),
  detail: z.string().max(400).optional(),
  default_selected: z.boolean().default(false),
});
export type ServerTaskPlanOption = z.infer<typeof ServerTaskPlanOption>;

/** Bounded plan produced after inspection and presented once to the owner when approval is needed. */
export const ServerTaskPlan = z.object({
  revision: z.number().int().positive(),
  summary: z.string().min(1).max(600),
  operations: z.array(ServerTaskPlannedOp),
  estimated_bytes: z.number().int().nonnegative().nullable().default(null),
  services_affected: z.array(z.string()).default([]),
  paths_affected: z.array(z.string()).default([]),
  network_exposure: NetworkExposure.default('none'),
  requires_approval: z.boolean(),
  approval_reason: z.string().nullable().default(null),
  /** When this revision expands an earlier approved plan, describes only the delta. */
  scope_change_summary: z.string().nullable().default(null),
  options: z.array(ServerTaskPlanOption).default([]),
  remember_key: z.string().nullable().default(null),
  remember_label: z.string().nullable().default(null),
});
export type ServerTaskPlan = z.infer<typeof ServerTaskPlan>;

/** One approved operation bound by cryptographic fingerprint inside a grant. */
export const ApprovedOpEntry = z.object({
  op_id: z.string().min(1),
  kind: ServerTaskOperationKind,
  target: z.string().min(1),
  /** SHA-256 fingerprint of canonicalized `(kind, target, details)` locked at approval time. */
  fingerprint: z.string().min(16),
});
export type ApprovedOpEntry = z.infer<typeof ApprovedOpEntry>;

/** Task-scoped authorization grant checked live before every mutating host operation. */
export const ServerTaskGrant = z.object({
  id: Id,
  task_id: Id,
  parent_grant_id: Id.nullable().default(null),
  owner_actor: z.string().min(1),
  plan_revision: z.number().int().positive(),
  policy_version: z.number().int().nonnegative(),
  approved_ops: z.array(ApprovedOpEntry),
  allowed_paths: z.array(z.string()).default([]),
  allowed_packages: z.array(z.string()).default([]),
  allowed_services: z.array(z.string()).default([]),
  max_bytes: z.number().int().nonnegative().nullable().default(null),
  selected_options: z.array(z.string()).default([]),
  auto_granted: z.boolean().default(false),
  expires_at: Timestamp,
  revoked_at: Timestamp.nullable().default(null),
  revoke_reason: z.string().nullable().default(null),
  created_at: Timestamp,
});
export type ServerTaskGrant = z.infer<typeof ServerTaskGrant>;

export const ServerTaskStepStatus = z.enum([
  'pending',
  'running',
  'done',
  'skipped',
  'failed',
  'cancelled',
  'uncertain',
]);
export type ServerTaskStepStatus = z.infer<typeof ServerTaskStepStatus>;

/** Persisted checkpoint for one step of a server task. */
export const ServerTaskStep = z.object({
  id: Id,
  task_id: Id,
  op_id: z.string(),
  kind: ServerTaskOperationKind,
  title: z.string(),
  status: ServerTaskStepStatus,
  progress_text: z.string().nullable().default(null),
  bytes_done: z.number().int().nonnegative().nullable().default(null),
  bytes_total: z.number().int().nonnegative().nullable().default(null),
  intended_effect: JsonObject.nullable().default(null),
  result: JsonObject.nullable().default(null),
  error: z.string().nullable().default(null),
  started_at: Timestamp.nullable().default(null),
  ended_at: Timestamp.nullable().default(null),
});
export type ServerTaskStep = z.infer<typeof ServerTaskStep>;

/** Recorded host file edit with protected backup metadata for safe Undo. */
export const ServerTaskFileChange = z.object({
  id: Id,
  task_id: Id,
  path: z.string(),
  action: z.enum(['created', 'modified', 'deleted']),
  before_sha256: z.string().nullable(),
  after_sha256: z.string().nullable(),
  backup_path: z.string().nullable(),
  diff_preview: z.string().nullable(),
  undone_at: Timestamp.nullable().default(null),
  created_at: Timestamp,
});
export type ServerTaskFileChange = z.infer<typeof ServerTaskFileChange>;

export const VerificationCheck = z.object({
  name: z.string(),
  ok: z.boolean(),
  detail: z.string(),
});
export type VerificationCheck = z.infer<typeof VerificationCheck>;

export const ServerTaskVerification = z.object({
  passed: z.boolean(),
  checks: z.array(VerificationCheck),
});
export type ServerTaskVerification = z.infer<typeof ServerTaskVerification>;

/** Remembered repeatable permission rule shown and revocable in Settings → Permissions → Server tasks. */
export const ServerTaskRule = z.object({
  id: Id,
  rule_key: z.string().min(1).max(256),
  kind: ServerTaskOperationKind,
  target: z.string().min(1).max(1024),
  label: z.string().min(1).max(200),
  constraints: JsonObject.default({}),
  owner_actor: z.string().min(1),
  created_at: Timestamp,
  revoked_at: Timestamp.nullable().default(null),
});
export type ServerTaskRule = z.infer<typeof ServerTaskRule>;

/** Public redacted server task record (API, SSE, Convo card, CLI). */
export const ServerTask = z.object({
  id: Id,
  parent_task_id: Id.nullable(),
  thread_id: ThreadId,
  run_id: Id.nullable(),
  card_node_id: NodeId.nullable(),
  kind: ServerTaskKind,
  title: z.string(),
  goal: z.string(),
  /** Server-captured initiating user message (never model-forged). */
  source_message: z.string(),
  source_node_id: NodeId.nullable(),
  sender_origin: SenderOrigin,
  status: ServerTaskStatus,
  progress_label: z.string().nullable(),
  bytes_done: z.number().int().nonnegative().nullable(),
  bytes_total: z.number().int().nonnegative().nullable(),
  plan: ServerTaskPlan.nullable(),
  plan_revision: z.number().int().nonnegative(),
  grant_id: Id.nullable(),
  /** Trusted sign-in link shown while `status === 'awaiting_login'`. */
  login_url: z.string().nullable(),
  login_label: z.string().nullable(),
  verification: ServerTaskVerification.nullable(),
  summary: z.string().nullable(),
  recovery_actions: z.array(z.string()).default([]),
  error: z.string().nullable(),
  /** True while waiting for the owner to enable Server tasks inline on first use. */
  needs_enable: z.boolean().default(false),
  /** True when at least one file change can still be safely undone. */
  can_undo: z.boolean().default(false),
  created_at: Timestamp,
  started_at: Timestamp.nullable(),
  ended_at: Timestamp.nullable(),
  updated_at: Timestamp,
});
export type ServerTask = z.infer<typeof ServerTask>;

// ---------------------------------------------------------------------------
// Policy & API payloads
// ---------------------------------------------------------------------------

export const DEFAULT_TRUSTED_MODEL_ORGS = [
  'mistralai',
  'bartowski',
  'unsloth',
  'ggml-org',
  'Qwen',
  'meta-llama',
  'mradermacher',
] as const;

export const ServerTasksPolicy = z.object({
  enabled: z.boolean().default(false),
  auto_model_downloads: z.boolean().default(true),
  model_storage_budget_gb: z.number().min(1).max(10_000).default(50),
  trusted_model_orgs: z.array(z.string().min(1).max(120)).default([...DEFAULT_TRUSTED_MODEL_ORGS]),
  project_folders: z.array(z.string().min(1).max(1024)).default([]),
  system_changes: z.enum(['ask_once', 'disabled']).default('ask_once'),
  allow_advanced_commands: z.boolean().default(false),
  max_parallel_tasks: z.number().int().min(1).max(8).default(3),
  policy_version: z.number().int().nonnegative().default(1),
});
export type ServerTasksPolicy = z.infer<typeof ServerTasksPolicy>;

export const ServerTasksPolicyPatch = z.object({
  enabled: z.boolean().optional(),
  auto_model_downloads: z.boolean().optional(),
  model_storage_budget_gb: z.number().min(1).max(10_000).optional(),
  trusted_model_orgs: z.array(z.string().min(1).max(120)).optional(),
  project_folders: z.array(z.string().min(1).max(1024)).optional(),
  system_changes: z.enum(['ask_once', 'disabled']).optional(),
  allow_advanced_commands: z.boolean().optional(),
  max_parallel_tasks: z.number().int().min(1).max(8).optional(),
});
export type ServerTasksPolicyPatch = z.infer<typeof ServerTasksPolicyPatch>;

export const ServerTaskSubtaskInput = z.object({
  goal: z.string().trim().min(1).max(1000),
  kind: z.enum(['model_download', 'tailscale_setup', 'project_work', 'software_install', 'custom_command']),
  model_query: z.string().trim().min(1).max(200).optional(),
  project_path: z.string().trim().min(1).max(1024).optional(),
  packages: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
  services: z.array(z.string().trim().min(1).max(128)).max(10).optional(),
  share_opentruffle: z.boolean().optional(),
  login_server: z.string().trim().min(1).max(2048).optional(),
  command: z.string().trim().min(1).max(2000).optional(),
  cwd: z.string().trim().min(1).max(1024).optional(),
  edits: z
    .array(
      z.object({
        path: z.string().trim().min(1).max(1024),
        content: z.string().max(1_000_000),
      }),
    )
    .max(20)
    .optional(),
});
export type ServerTaskSubtaskInput = z.infer<typeof ServerTaskSubtaskInput>;

export const ServerTaskCreate = z.object({
  thread_id: ThreadId.default(0),
  goal: z.string().trim().min(1).max(2000),
  kind: z
    .enum(['auto', 'model_download', 'tailscale_setup', 'project_work', 'software_install', 'custom_command'])
    .default('auto'),
  model_query: z.string().trim().min(1).max(200).optional(),
  project_path: z.string().trim().min(1).max(1024).optional(),
  packages: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
  services: z.array(z.string().trim().min(1).max(128)).max(10).optional(),
  share_opentruffle: z.boolean().optional(),
  login_server: z.string().trim().min(1).max(2048).optional(),
  command: z.string().trim().min(1).max(2000).optional(),
  cwd: z.string().trim().min(1).max(1024).optional(),
  edits: z
    .array(
      z.object({
        path: z.string().trim().min(1).max(1024),
        content: z.string().max(1_000_000),
      }),
    )
    .max(20)
    .optional(),
  subtasks: z.array(ServerTaskSubtaskInput).max(4).optional(),
});
export type ServerTaskCreate = z.input<typeof ServerTaskCreate>;
export type ServerTaskCreateParsed = z.infer<typeof ServerTaskCreate>;

export const ServerTasksQuery = z.object({
  status: ServerTaskStatus.optional(),
  thread_id: z.coerce.number().int().optional(),
  parent_task_id: Id.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ServerTasksQuery = z.input<typeof ServerTasksQuery>;

export const ServerTaskApproveBody = z.object({
  /** When the task parked because server tasks were off, enable them in one click. */
  enable_server_tasks: z.boolean().optional(),
  /** Optional plan option ids chosen on the approval card (e.g. `share_opentruffle`). */
  selected_options: z.array(z.string().min(1).max(64)).default([]),
  /** Save the plan's repeatable rule in Settings → Permissions → Server tasks. */
  remember: z.boolean().optional(),
  /** Guard against stale approvals when a plan revised while the card was open. */
  plan_revision: z.number().int().positive().optional(),
});
export type ServerTaskApproveBody = z.input<typeof ServerTaskApproveBody>;

export const ServerTaskRejectBody = z.object({
  note: z.string().max(500).optional(),
});
export type ServerTaskRejectBody = z.input<typeof ServerTaskRejectBody>;

export const ServerTaskUndoBody = z.object({
  change_id: Id.optional(),
});
export type ServerTaskUndoBody = z.input<typeof ServerTaskUndoBody>;

export const ServerTaskResponse = z.object({ task: ServerTask });
export type ServerTaskResponse = z.infer<typeof ServerTaskResponse>;

export const ServerTaskListResponse = z.object({ tasks: z.array(ServerTask) });
export type ServerTaskListResponse = z.infer<typeof ServerTaskListResponse>;

export const ServerTaskDetailResponse = z.object({
  task: ServerTask,
  steps: z.array(ServerTaskStep),
  children: z.array(ServerTask),
  file_changes: z.array(ServerTaskFileChange),
  grant: ServerTaskGrant.nullable(),
});
export type ServerTaskDetailResponse = z.infer<typeof ServerTaskDetailResponse>;

export const ServerTaskApproveResponse = z.object({
  task: ServerTask,
  grant: ServerTaskGrant,
});
export type ServerTaskApproveResponse = z.infer<typeof ServerTaskApproveResponse>;

export const ServerTaskUndoResponse = z.object({
  task: ServerTask,
  restored: z.array(z.string()),
  skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
});
export type ServerTaskUndoResponse = z.infer<typeof ServerTaskUndoResponse>;

export const ServerTasksPolicyResponse = z.object({
  policy: ServerTasksPolicy,
  rules: z.array(ServerTaskRule),
});
export type ServerTasksPolicyResponse = z.infer<typeof ServerTasksPolicyResponse>;

export const ServerTasksStopAllResponse = z.object({
  stopped: z.number().int().nonnegative(),
});
export type ServerTasksStopAllResponse = z.infer<typeof ServerTasksStopAllResponse>;

// ---------------------------------------------------------------------------
// Custom model discovery & separate inventory (docs/server-tasks.md)
// ---------------------------------------------------------------------------

export const CustomModelFormat = z.enum(['gguf', 'safetensors', 'other']);
export type CustomModelFormat = z.infer<typeof CustomModelFormat>;

export const CustomModelEntry = z.object({
  id: Id,
  family: z.string(),
  repo: z.string(),
  publisher: z.string(),
  /** Full 40-char commit SHA pinned before transferring. */
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  filename: z.string(),
  quantization: z.string().nullable(),
  format: CustomModelFormat,
  /** Path relative to `<dataDir>/models/`. */
  local_path: z.string(),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  verified: z.boolean(),
  downloaded_at: Timestamp,
});
export type CustomModelEntry = z.infer<typeof CustomModelEntry>;

export const CustomModelManifest = z.object({
  version: z.literal(1),
  models: z.array(CustomModelEntry),
  updated_at: Timestamp,
});
export type CustomModelManifest = z.infer<typeof CustomModelManifest>;

export const DiscoveredModelCandidate = z.object({
  query: z.string(),
  family: z.string(),
  repo: z.string(),
  publisher: z.string(),
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  filename: z.string(),
  quantization: z.string().nullable(),
  format: CustomModelFormat,
  bytes: z.number().int().nonnegative(),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  download_url: z.string().url(),
  gated: z.boolean(),
  trusted: z.boolean(),
  compatible: z.boolean(),
  compatibility_note: z.string().nullable(),
  already_downloaded: z.boolean(),
  existing_entry_id: Id.nullable(),
  alternatives: z
    .array(
      z.object({
        repo: z.string(),
        filename: z.string(),
        quantization: z.string().nullable(),
        bytes: z.number().int().nonnegative(),
      }),
    )
    .default([]),
});
export type DiscoveredModelCandidate = z.infer<typeof DiscoveredModelCandidate>;

export const CustomModelListResponse = z.object({
  models: z.array(CustomModelEntry),
  total_bytes: z.number().int().nonnegative(),
  budget_bytes: z.number().int().nonnegative(),
});
export type CustomModelListResponse = z.infer<typeof CustomModelListResponse>;
