import { z } from 'zod';
import { CardDraft } from './cards.js';
import { Id, JsonObject, NodeId, Sha256, ThreadId, Timestamp, Urgency } from './common.js';
import { CauseKind, EntityKind, InsightScope } from './memory.js';
import { ScheduleCreate, ScheduleUpdate } from './schedules.js';
import { AmbientState } from './system.js';

// ---------------------------------------------------------------------------
// Built-in tools and their argument schemas (§4.2). Each provider package
// implements the tools it owns; names here are the stable toolset contract.
// ---------------------------------------------------------------------------

export const BUILTIN_TOOL_ARGS = {
  // agent
  server_task_start: z.object({
    goal: z.string().min(1),
    kind: z
      .enum(['auto', 'model_download', 'tailscale_setup', 'project_work', 'software_install', 'custom_command'])
      .optional(),
    options: JsonObject.optional(),
  }),
  server_task_status: z.object({ task_id: Id.optional() }),
  server_task_stop: z.object({ task_id: Id }),
  tools_find: z.object({ query: z.string(), app: z.string().optional() }),
  app_call: z.object({ tool: z.string(), args: JsonObject.default({}) }),
  history_search: z.object({
    query: z.string(),
    thread: ThreadId.optional(),
    from: Timestamp.optional(),
    to: Timestamp.optional(),
  }),
  history_read: z.object({ node_from: NodeId, node_to: NodeId }),
  history_expand: z.object({ summary_id: NodeId, page: z.number().int().nonnegative().optional() }),
  context_message: z.object({ thread: ThreadId, text: z.string().min(1) }),
  threads_list: z.object({ include_hidden: z.boolean().optional() }),
  attachment_read: z.object({ id: Sha256 }),
  attachment_create: z.object({
    filename: z.string().min(1).max(255),
    content: z.string(),
    encoding: z.enum(['utf8', 'base64']).default('utf8'),
    mime: z.string().optional(),
    caption: z.string().max(500).optional(),
  }),
  doc_extract: z.object({ id: Sha256, pages: z.string().optional() }),
  // persistent shared workspace
  workspace_list: z.object({
    path: z.string().optional(),
    recursive: z.boolean().optional(),
  }),
  workspace_read: z.object({
    path: z.string().min(1),
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().optional(),
  }),
  workspace_write: z.object({
    path: z.string().min(1),
    content: z.string(),
    encoding: z.enum(['utf8', 'base64']).default('utf8'),
  }),
  workspace_delete: z.object({
    path: z.string().min(1),
    recursive: z.boolean().optional(),
  }),
  workspace_import: z.object({
    attachment_id: Sha256,
    path: z.string().min(1).optional(),
  }),
  workspace_attach: z.object({
    path: z.string().min(1),
    filename: z.string().min(1).max(255).optional(),
    mime: z.string().optional(),
    caption: z.string().max(500).optional(),
  }),
  // memory
  memory_search: z.object({
    query: z.string(),
    tags: z.array(z.string()).optional(),
    limit: z.number().int().positive().optional(),
  }),
  memory_write: z.object({
    text: z.string().min(1),
    tags: z.array(z.string()).optional(),
    entities: z.array(z.object({ kind: EntityKind, name: z.string() })).optional(),
  }),
  memory_update: z.object({ id: Id, text: z.string().min(1), tags: z.array(z.string()).optional() }),
  memory_retire: z.object({ id: Id, reason: z.string() }),
  profile_set: z.object({ key: z.string(), value: z.string() }),
  insight_write: z.object({
    text: z.string(),
    scope: InsightScope,
    scope_ref: z.string().optional(),
    cause_kind: CauseKind.optional(),
  }),
  insight_revise: z.object({ id: Id, text: z.string(), cause_kind: CauseKind.optional() }),
  // proactive
  reminder_create: z.object({ text: z.string(), at: Timestamp, thread_id: ThreadId.optional() }),
  schedule_create: ScheduleCreate,
  schedule_list: z.object({ owner: z.enum(['user', 'app', 'system']).optional() }),
  schedule_update: z.object({ id: Id }).extend(ScheduleUpdate.shape),
  schedule_delete: z.object({ id: Id }),
  home_card_upsert: CardDraft,
  home_card_remove: z.object({ id: Id.optional(), dedupe_key: z.string().optional() }),
  // notify
  notify_user: z.object({
    title: z.string(),
    body: z.string(),
    urgency: Urgency.default('normal'),
    link: z.string().optional(),
  }),
  // connectors/web
  web_search: z.object({ q: z.string(), limit: z.number().int().positive().optional() }),
  web_fetch: z.object({ url: z.string(), max_chars: z.number().int().positive().optional() }),
  // browser
  browser_open: z.object({ url: z.string(), profile: z.string().optional() }),
  browser_snapshot: z.object({ profile: z.string().optional() }),
  browser_click: z.object({ ref: z.string(), profile: z.string().optional() }),
  browser_type: z.object({
    ref: z.string(),
    text: z.string(),
    submit: z.boolean().optional(),
    profile: z.string().optional(),
  }),
  browser_select: z.object({ ref: z.string(), value: z.string(), profile: z.string().optional() }),
  browser_screenshot: z.object({ profile: z.string().optional(), full_page: z.boolean().optional() }),
  browser_close: z.object({ profile: z.string().optional() }),
  // apps
  app_search: z.object({ query: z.string() }),
  app_install: z.object({ source: z.string() }),
  app_uninstall: z.object({ app_id: z.string() }),
  connection_status: z.object({ app_id: z.string().optional() }),
  // sandbox
  tool_create: z.object({
    name: z.string().regex(/^[a-z][a-z0-9_]*$/),
    description: z.string(),
    schema: JsonObject,
    code: z.string(),
  }),
  tool_run: z.object({ name: z.string(), args: JsonObject.default({}) }),
  skill_read: z.object({ name: z.string() }),
  // map
  map_query: z.object({ q: z.string() }),
  project_create: z.object({ name: z.string(), query: z.string() }),
  // ambient
  ambient_set: z.object({ state: AmbientState.optional(), theme: z.string().optional(), until: Timestamp.optional() }),
  // inference
  ask_frontier: z.object({ prompt: z.string(), include_node_ids: z.array(NodeId).optional() }),
} as const;

export type BuiltinToolName = keyof typeof BUILTIN_TOOL_ARGS;
export type BuiltinToolArgs<T extends BuiltinToolName> = z.infer<(typeof BUILTIN_TOOL_ARGS)[T]>;

/** Tools available only in Bulletin and System threads (§4.2). */
export const BULLETIN_ONLY_TOOLS: readonly BuiltinToolName[] = ['home_card_upsert', 'home_card_remove'];

/** Tools that always require approval regardless of permission level (§4.2). */
export const ALWAYS_APPROVE_TOOLS: readonly BuiltinToolName[] = ['app_install', 'app_uninstall', 'tool_create'];

/** Name fragments that force a tool to be classed as a write (§4.3 ALWAYS_WRITE). */
export const ALWAYS_WRITE_PATTERNS: readonly RegExp[] = [
  /pay/i,
  /send/i,
  /purchase/i,
  /delete/i,
  /order/i,
  /transfer/i,
];

/** Disabled in air-gap mode (§6.3). */
export const AIRGAP_DISABLED_TOOLS: readonly BuiltinToolName[] = [
  'web_search',
  'web_fetch',
  'ask_frontier',
  'app_search',
  'app_install',
];
