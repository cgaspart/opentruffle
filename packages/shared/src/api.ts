import { z } from 'zod';
import {
  APP_BUNDLE_MAX_BYTES,
  App,
  AppBundleUploaded,
  AppContextSubmit,
  AppUpdateInfo,
  AppUpdateRequest,
  AppUpdateResult,
  CatalogEntry,
  Connection,
  ConnectionCreate,
  ConnectionUpdate,
  DataSources,
  GlobalPermissionSetting,
  InstallRequest,
  InstallSession,
  InstallStepAnswer,
  OAuthCallbackQuery,
  PurgeResult,
  SkillInfo,
  ToolIcons,
  UserTool,
  UserToolDetail,
  UserToolPatch,
} from './apps.js';
import { Card, CardActionRequest, CardAskRequest, CardAskResponse } from './cards.js';
import { Id, NodeId, Ok, QueryBool, QueryInt, Sha256, Timestamp } from './common.js';
import { SettingsPatch, SettingsSchema } from './config.js';
import {
  Approval,
  ApprovalDecision,
  ApprovalsQuery,
  AttachmentMeta,
  Node,
  Run,
  SearchHit,
  SendMessage,
  Thread,
  ThreadReset,
} from './convo.js';
import {
  Adapter,
  Dream,
  DreamDetail,
  DreamDoctorRequest,
  DreamDoctorResult,
  DreamSettings,
  DreamStatus,
  Lesson,
} from './dream.js';
import { EventsQuery } from './events.js';
import {
  OpenAIChatCompletionRequest,
  OpenAIEmbeddingsRequest,
  OpenAIEmbeddingsResponse,
  OpenAIModelsResponse,
} from './inference.js';
import { LongJobCreate, LongJobList, LongJobResponse, LongJobsQuery } from './long-jobs.js';
import {
  MapClusterItemsResponse,
  MapItemsQuery,
  MapItemsResponse,
  MapProjectRequest,
  MapProjectResult,
  MapQuery,
  MapQueryRequest,
  MapQueryResult,
  MapResponse,
  MapSearchQuery,
  MoodboardCreate,
  MoodboardCreated,
  MoodboardList,
  MoodboardResponse,
  MoodboardsQuery,
} from './map.js';
import {
  CustomInstructions,
  Entity,
  EntityWithLinks,
  Insight,
  InsightUpdate,
  Memory,
  MemoryCreate,
  MemoryUpdate,
  ProfileEntry,
  ProfileEntryCreate,
  ProfileEntryUpdate,
  TagCount,
} from './memory.js';
import { Schedule, ScheduleCreate, ScheduleUpdate } from './schedules.js';
import {
  CustomModelListResponse,
  ServerTaskApproveBody,
  ServerTaskApproveResponse,
  ServerTaskCreate,
  ServerTaskDetailResponse,
  ServerTaskListResponse,
  ServerTaskRejectBody,
  ServerTaskResponse,
  ServerTasksPolicyPatch,
  ServerTasksPolicyResponse,
  ServerTasksQuery,
  ServerTasksStopAllResponse,
  ServerTaskUndoBody,
  ServerTaskUndoResponse,
} from './server-tasks.js';
import {
  AirgapVerify,
  AmbientSetArgs,
  AmbientStatus,
  ApiKey,
  ApiKeyCreate,
  ApiKeyCreated,
  AuthStatus,
  BackupFile,
  BackupResult,
  BROWSER_PROFILE_RE,
  BrowserProfiles,
  Device,
  DeviceUpdate,
  ExportResult,
  FactoryResetRequest,
  LoginRequest,
  LoginResponse,
  LogsQuery,
  LogsResponse,
  Meeting,
  MeetingAudioAck,
  MeetingAudioQuery,
  MeetingCreate,
  MeetingEndResponse,
  MeetingsQuery,
  MeetingTranscriptQuery,
  Passkey,
  PasskeyOptionsRequest,
  PasskeyVerifyRequest,
  PasskeyVerifyResponse,
  PassphraseChange,
  PresencePing,
  ProfileAccessResponse,
  ProfileSetting,
  PushSubscriptionJSON,
  RecoveryCodesResponse,
  RecoveryRequest,
  RecoveryResponse,
  RemoteRequest,
  RemoteStatus,
  RestoreOutcome,
  RestoreRequest,
  RestoreResult,
  SecretKey,
  SecretStatus,
  SecretValue,
  SetupRequest,
  SetupResponse,
  ShortcutAskRequest,
  ShortcutTextResponse,
  SiteGrantRequest,
  StorageStatus,
  SystemStatus,
  ToggleRequest,
  Transcript,
  TtsRequest,
  UpdateInfo,
  VapidResponse,
  WebAuthnJSON,
} from './system.js';

// ---------------------------------------------------------------------------
// HTTP API contract (§3.4). Every route under `/api` (plus /v1, /if2/v1) has
// one entry: method, path (Hono syntax), and zod schemas for params, query,
// body and response. Server routes validate with these; the PWA and `ot`
// derive request/response types from them.
//
// Order matters: Hono matches in registration order and mount helpers iterate
// this table, so a static path must come before any `:param` sibling that
// would also match it (asserted by the contract tests).
// ---------------------------------------------------------------------------

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Non-JSON payloads. */
export type BodyKind = 'json' | 'multipart' | 'binary' | 'none';
export type ResponseKind = 'json' | 'sse' | 'binary' | 'redirect' | 'html';

export interface RouteDef {
  method: HttpMethod;
  path: string;
  /** Package whose `http(deps)` mounts this route. */
  owner:
    | 'server'
    | 'agent'
    | 'proactive'
    | 'memory'
    | 'map'
    | 'dream'
    | 'apps'
    | 'speech'
    | 'notify'
    | 'ambient'
    | 'sandbox'
    | 'browser';
  auth: 'none' | 'session' | 'app_token' | `scope:${string}`;
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  bodyKind?: BodyKind;
  response?: z.ZodType;
  responseKind?: ResponseKind;
  /** Success status (default 200). */
  status?: number;
  /** Accepted content types for binary bodies. */
  accepts?: readonly string[];
}

const route = <const R extends RouteDef>(r: R): R => r;

const P = {
  id: z.object({ id: Id }),
  intId: z.object({ id: z.coerce.number().int() }),
  threadId: z.object({ id: z.coerce.number().int() }),
  session: z.object({ session: Id }),
  toolName: z.object({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/)
      .max(64),
  }),
  profile: z.object({ profile: z.string().regex(BROWSER_PROFILE_RE) }),
};

/** Passkey ceremonies; `{register,login}/{options,verify}`. */
const passkeyRoutes = {
  'POST /auth/passkey/register/options': route({
    method: 'POST',
    path: '/auth/passkey/register/options',
    owner: 'server',
    auth: 'session',
    body: PasskeyOptionsRequest,
    response: WebAuthnJSON,
  }),
  'POST /auth/passkey/register/verify': route({
    method: 'POST',
    path: '/auth/passkey/register/verify',
    owner: 'server',
    auth: 'session',
    body: PasskeyVerifyRequest,
    response: PasskeyVerifyResponse,
  }),
  'POST /auth/passkey/login/options': route({
    method: 'POST',
    path: '/auth/passkey/login/options',
    owner: 'server',
    auth: 'none',
    body: PasskeyOptionsRequest,
    response: WebAuthnJSON,
  }),
  'POST /auth/passkey/login/verify': route({
    method: 'POST',
    path: '/auth/passkey/login/verify',
    owner: 'server',
    auth: 'none',
    body: PasskeyVerifyRequest,
    response: PasskeyVerifyResponse,
  }),
} as const;

/** `POST /threads/:id/{hide,restore,read}`: the updated thread. */
const threadAction = <const A extends 'hide' | 'restore' | 'read'>(action: A) =>
  route({
    method: 'POST',
    path: `/threads/:id/${action}` as const,
    owner: 'agent',
    auth: 'session',
    params: P.threadId,
    response: z.object({ thread: Thread }),
  });

export const routes = {
  // ---- Auth and devices (server) -------------------------------------------------
  'GET /auth/status': route({
    method: 'GET',
    path: '/auth/status',
    owner: 'server',
    auth: 'none',
    response: AuthStatus,
  }),
  'POST /auth/setup': route({
    method: 'POST',
    path: '/auth/setup',
    owner: 'server',
    auth: 'none',
    body: SetupRequest,
    response: SetupResponse,
    status: 201,
  }),
  'POST /auth/login': route({
    method: 'POST',
    path: '/auth/login',
    owner: 'server',
    auth: 'none',
    body: LoginRequest,
    response: LoginResponse,
  }),
  ...passkeyRoutes,
  'POST /auth/recovery': route({
    method: 'POST',
    path: '/auth/recovery',
    owner: 'server',
    auth: 'none',
    body: RecoveryRequest,
    response: RecoveryResponse,
  }),
  'POST /auth/logout': route({ method: 'POST', path: '/auth/logout', owner: 'server', auth: 'session', response: Ok }),
  // Settings → Account
  'POST /auth/passphrase': route({
    method: 'POST',
    path: '/auth/passphrase',
    owner: 'server',
    auth: 'session',
    body: PassphraseChange,
    response: Ok,
  }),
  'GET /auth/passkeys': route({
    method: 'GET',
    path: '/auth/passkeys',
    owner: 'server',
    auth: 'session',
    response: z.object({ passkeys: z.array(Passkey) }),
  }),
  'DELETE /auth/passkeys/:id': route({
    method: 'DELETE',
    path: '/auth/passkeys/:id',
    owner: 'server',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),
  'POST /auth/recovery-codes': route({
    method: 'POST',
    path: '/auth/recovery-codes',
    owner: 'server',
    auth: 'session',
    response: RecoveryCodesResponse,
  }),
  /** PWA foreground ping (§4.1 unread, §4.7.1 idle). */
  'POST /presence': route({
    method: 'POST',
    path: '/presence',
    owner: 'server',
    auth: 'session',
    body: PresencePing,
    response: Ok,
  }),
  'GET /devices': route({
    method: 'GET',
    path: '/devices',
    owner: 'server',
    auth: 'session',
    response: z.object({ devices: z.array(Device) }),
  }),
  'GET /devices/:id': route({
    method: 'GET',
    path: '/devices/:id',
    owner: 'server',
    auth: 'session',
    params: P.id,
    response: Device,
  }),
  'PATCH /devices/:id': route({
    method: 'PATCH',
    path: '/devices/:id',
    owner: 'server',
    auth: 'session',
    params: P.id,
    body: DeviceUpdate,
    response: Device,
  }),
  'DELETE /devices/:id': route({
    method: 'DELETE',
    path: '/devices/:id',
    owner: 'server',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),
  'POST /devices/:id/push': route({
    method: 'POST',
    path: '/devices/:id/push',
    owner: 'notify',
    auth: 'session',
    params: P.id,
    body: PushSubscriptionJSON,
    response: Device,
  }),
  'GET /push/vapid': route({
    method: 'GET',
    path: '/push/vapid',
    owner: 'notify',
    auth: 'session',
    response: VapidResponse,
  }),
  'GET /api-keys': route({
    method: 'GET',
    path: '/api-keys',
    owner: 'server',
    auth: 'session',
    response: z.object({ keys: z.array(ApiKey) }),
  }),
  'POST /api-keys': route({
    method: 'POST',
    path: '/api-keys',
    owner: 'server',
    auth: 'session',
    body: ApiKeyCreate,
    response: ApiKeyCreated,
    status: 201,
  }),
  'DELETE /api-keys/:id': route({
    method: 'DELETE',
    path: '/api-keys/:id',
    owner: 'server',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),

  // ---- Convo (agent) -------------------------------------------------------------
  'GET /threads': route({
    method: 'GET',
    path: '/threads',
    owner: 'agent',
    auth: 'session',
    query: z.object({ include_hidden: QueryBool.optional() }),
    response: z.object({ threads: z.array(Thread) }),
  }),
  'POST /threads': route({
    method: 'POST',
    path: '/threads',
    owner: 'agent',
    auth: 'session',
    body: z.object({ kind: z.literal('side'), parent_node_id: NodeId.optional(), title: z.string().optional() }),
    response: z.object({ thread: Thread }),
    status: 201,
  }),
  'PATCH /threads/:id': route({
    method: 'PATCH',
    path: '/threads/:id',
    owner: 'agent',
    auth: 'session',
    params: P.threadId,
    body: z.object({ title: z.string().min(1).max(200) }),
    response: z.object({ thread: Thread }),
  }),
  'POST /threads/:id/hide': threadAction('hide'),
  'POST /threads/:id/restore': threadAction('restore'),
  'POST /threads/:id/read': { ...threadAction('read'), body: z.object({ node_id: NodeId.optional() }) },
  'POST /threads/:id/interrupt': route({
    method: 'POST',
    path: '/threads/:id/interrupt',
    owner: 'agent',
    auth: 'session',
    params: P.threadId,
    response: Ok,
  }),
  'POST /threads/:id/reset': route({
    method: 'POST',
    path: '/threads/:id/reset',
    owner: 'agent',
    auth: 'session',
    params: P.threadId,
    body: ThreadReset,
    response: z.object({ thread: Thread }),
  }),
  'GET /threads/:id/nodes': route({
    method: 'GET',
    path: '/threads/:id/nodes',
    owner: 'agent',
    auth: 'session',
    params: P.threadId,
    query: z.object({ before: QueryInt.optional(), limit: QueryInt.pipe(z.number().min(1).max(200)).optional() }),
    response: z.object({ nodes: z.array(Node), has_more: z.boolean() }),
  }),
  'POST /threads/:id/messages': route({
    method: 'POST',
    path: '/threads/:id/messages',
    owner: 'agent',
    auth: 'session',
    params: P.threadId,
    body: SendMessage,
    response: z.object({ node_id: NodeId, run_id: Id }),
    status: 202,
  }),
  'GET /nodes/:id': route({
    method: 'GET',
    path: '/nodes/:id',
    owner: 'agent',
    auth: 'session',
    params: P.intId,
    response: z.object({ node: Node }),
  }),
  'GET /approvals': route({
    method: 'GET',
    path: '/approvals',
    owner: 'agent',
    auth: 'session',
    query: ApprovalsQuery,
    response: z.object({ approvals: z.array(Approval) }),
  }),
  'GET /approvals/:id': route({
    method: 'GET',
    path: '/approvals/:id',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    response: z.object({ approval: Approval }),
  }),
  'POST /approvals/:id': route({
    method: 'POST',
    path: '/approvals/:id',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    body: ApprovalDecision,
    response: z.object({ approval: Approval }),
  }),
  'GET /search': route({
    method: 'GET',
    path: '/search',
    owner: 'agent',
    auth: 'session',
    query: z.object({ q: z.string().min(1), thread: QueryInt.optional(), limit: QueryInt.optional() }),
    response: z.object({ hits: z.array(SearchHit) }),
  }),
  /** Multipart: one file per part, named ATTACHMENT_FORM_FIELD (`file`); non-file parts are ignored. */
  'POST /attachments': route({
    method: 'POST',
    path: '/attachments',
    owner: 'agent',
    auth: 'session',
    bodyKind: 'multipart',
    response: z.object({ attachments: z.array(AttachmentMeta) }),
    status: 201,
  }),
  'GET /attachments/:id': route({
    method: 'GET',
    path: '/attachments/:id',
    owner: 'agent',
    auth: 'session',
    params: z.object({ id: Sha256 }),
    responseKind: 'binary',
  }),
  'GET /attachments/:id/thumb': route({
    method: 'GET',
    path: '/attachments/:id/thumb',
    owner: 'agent',
    auth: 'session',
    params: z.object({ id: Sha256 }),
    responseKind: 'binary',
  }),
  'GET /runs/:id': route({
    method: 'GET',
    path: '/runs/:id',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    response: z.object({
      run: Run,
      /**
       * Core's automatic retry of a fence-lost run (§4.1): the run this one retries, and the run
       * that retries this one (null when none). Absent on cores older than the contracts chunk.
       */
      retry_of: Id.nullable().optional(),
      retried_by: Id.nullable().optional(),
    }),
  }),
  'GET /runs/:id/events': route({
    method: 'GET',
    path: '/runs/:id/events',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    responseKind: 'sse',
  }),

  /** Long-context jobs (§1.4 L4), newest first, with what the long-context mode can do now. */
  'GET /long-jobs': route({
    method: 'GET',
    path: '/long-jobs',
    owner: 'agent',
    auth: 'session',
    query: LongJobsQuery,
    response: LongJobList,
  }),
  'POST /long-jobs': route({
    method: 'POST',
    path: '/long-jobs',
    owner: 'agent',
    auth: 'session',
    body: LongJobCreate,
    response: LongJobResponse,
    status: 202,
  }),
  'GET /long-jobs/:id': route({
    method: 'GET',
    path: '/long-jobs/:id',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    response: LongJobResponse,
  }),
  'POST /long-jobs/:id/cancel': route({
    method: 'POST',
    path: '/long-jobs/:id/cancel',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    response: LongJobResponse,
  }),

  // ---- Server tasks (delegated background sub-agents, owner-only via CREDENTIAL_ROUTE_KEYS) ------
  'GET /server-tasks/policy': route({
    method: 'GET',
    path: '/server-tasks/policy',
    owner: 'agent',
    auth: 'session',
    response: ServerTasksPolicyResponse,
  }),
  'PUT /server-tasks/policy': route({
    method: 'PUT',
    path: '/server-tasks/policy',
    owner: 'agent',
    auth: 'session',
    body: ServerTasksPolicyPatch,
    response: ServerTasksPolicyResponse,
  }),
  'POST /server-tasks/stop-all': route({
    method: 'POST',
    path: '/server-tasks/stop-all',
    owner: 'agent',
    auth: 'session',
    response: ServerTasksStopAllResponse,
  }),
  'DELETE /server-tasks/rules/:id': route({
    method: 'DELETE',
    path: '/server-tasks/rules/:id',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),
  'GET /server-tasks': route({
    method: 'GET',
    path: '/server-tasks',
    owner: 'agent',
    auth: 'session',
    query: ServerTasksQuery,
    response: ServerTaskListResponse,
  }),
  'POST /server-tasks': route({
    method: 'POST',
    path: '/server-tasks',
    owner: 'agent',
    auth: 'session',
    body: ServerTaskCreate,
    response: ServerTaskResponse,
    status: 202,
  }),
  'GET /server-tasks/:id': route({
    method: 'GET',
    path: '/server-tasks/:id',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    response: ServerTaskDetailResponse,
  }),
  'POST /server-tasks/:id/approve': route({
    method: 'POST',
    path: '/server-tasks/:id/approve',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    body: ServerTaskApproveBody,
    response: ServerTaskApproveResponse,
  }),
  'POST /server-tasks/:id/reject': route({
    method: 'POST',
    path: '/server-tasks/:id/reject',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    body: ServerTaskRejectBody,
    response: ServerTaskResponse,
  }),
  'POST /server-tasks/:id/cancel': route({
    method: 'POST',
    path: '/server-tasks/:id/cancel',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    response: ServerTaskResponse,
  }),
  'POST /server-tasks/:id/undo': route({
    method: 'POST',
    path: '/server-tasks/:id/undo',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    body: ServerTaskUndoBody,
    response: ServerTaskUndoResponse,
  }),
  'GET /models/custom': route({
    method: 'GET',
    path: '/models/custom',
    owner: 'agent',
    auth: 'session',
    response: CustomModelListResponse,
  }),
  'DELETE /models/custom/:id': route({
    method: 'DELETE',
    path: '/models/custom/:id',
    owner: 'agent',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),
  /** Phosphor icon per tool for the Convo trace (A10); cached for a minute. */
  'GET /tools/icons': route({
    method: 'GET',
    path: '/tools/icons',
    owner: 'agent',
    auth: 'session',
    response: ToolIcons,
  }),
  // ---- Home (proactive) -------------------------------------------------------------
  'GET /home/cards': route({
    method: 'GET',
    path: '/home/cards',
    owner: 'proactive',
    auth: 'session',
    response: z.object({ cards: z.array(Card) }),
  }),
  'POST /home/cards/:id/dismiss': route({
    method: 'POST',
    path: '/home/cards/:id/dismiss',
    owner: 'proactive',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),
  'POST /home/cards/:id/engage': route({
    method: 'POST',
    path: '/home/cards/:id/engage',
    owner: 'proactive',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),
  'POST /home/cards/:id/action': route({
    method: 'POST',
    path: '/home/cards/:id/action',
    owner: 'proactive',
    auth: 'session',
    params: P.id,
    body: CardActionRequest,
    /** Only `type:'tool'` actions are posted; `navigate` actions are handled by the PWA (400 otherwise). */
    response: z.object({
      status: z.enum(['done', 'approval_required', 'error']),
      result: z.unknown().optional(),
      approval_id: Id.optional(),
      error: z.string().optional(),
    }),
  }),
  'POST /home/cards/:id/ask': route({
    method: 'POST',
    path: '/home/cards/:id/ask',
    owner: 'proactive',
    auth: 'session',
    params: P.id,
    body: CardAskRequest,
    response: CardAskResponse,
    status: 202,
  }),
  'GET /schedules': route({
    method: 'GET',
    path: '/schedules',
    owner: 'proactive',
    auth: 'session',
    query: z.object({ owner: z.enum(['user', 'app', 'system']).optional() }),
    response: z.object({ schedules: z.array(Schedule) }),
  }),
  'GET /schedules/:id': route({
    method: 'GET',
    path: '/schedules/:id',
    owner: 'proactive',
    auth: 'session',
    params: P.id,
    response: Schedule,
  }),
  'POST /schedules': route({
    method: 'POST',
    path: '/schedules',
    owner: 'proactive',
    auth: 'session',
    body: ScheduleCreate,
    response: Schedule,
    status: 201,
  }),
  'PATCH /schedules/:id': route({
    method: 'PATCH',
    path: '/schedules/:id',
    owner: 'proactive',
    auth: 'session',
    params: P.id,
    body: ScheduleUpdate,
    response: Schedule,
  }),
  'DELETE /schedules/:id': route({
    method: 'DELETE',
    path: '/schedules/:id',
    owner: 'proactive',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),
  'POST /schedules/:id/run': route({
    method: 'POST',
    path: '/schedules/:id/run',
    owner: 'proactive',
    auth: 'session',
    params: P.id,
    response: z.object({ run_id: Id.nullable(), job_id: Id.nullable() }),
    status: 202,
  }),

  // ---- Memory ----------------------------------------------------------------------------
  'GET /memory/profile': route({
    method: 'GET',
    path: '/memory/profile',
    owner: 'memory',
    auth: 'session',
    response: z.object({ entries: z.array(ProfileEntry) }),
  }),
  'GET /memory/profile/:id': route({
    method: 'GET',
    path: '/memory/profile/:id',
    owner: 'memory',
    auth: 'session',
    params: P.id,
    response: ProfileEntry,
  }),
  'POST /memory/profile': route({
    method: 'POST',
    path: '/memory/profile',
    owner: 'memory',
    auth: 'session',
    body: ProfileEntryCreate,
    response: ProfileEntry,
    status: 201,
  }),
  'PATCH /memory/profile/:id': route({
    method: 'PATCH',
    path: '/memory/profile/:id',
    owner: 'memory',
    auth: 'session',
    params: P.id,
    body: ProfileEntryUpdate,
    response: ProfileEntry,
  }),
  'DELETE /memory/profile/:id': route({
    method: 'DELETE',
    path: '/memory/profile/:id',
    owner: 'memory',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),
  'GET /memory/items': route({
    method: 'GET',
    path: '/memory/items',
    owner: 'memory',
    auth: 'session',
    query: z.object({
      q: z.string().optional(),
      tag: z.string().optional(),
      include_retired: QueryBool.optional(),
      /**
       * Point-in-time view (§4.6 bi-temporal, Unix ms): only the versions that held at that
       * moment (valid time), retracted rows never; `include_retired` is then moot. Settings →
       * Memory "True on <date>".
       */
      as_of: QueryInt.pipe(z.number().int().nonnegative()).optional(),
      cursor: z.string().optional(),
      limit: QueryInt.optional(),
    }),
    response: z.object({
      items: z.array(Memory),
      next_cursor: z.string().nullable(),
      /**
       * Echo of the applied `as_of`. Older cores ignore the parameter and leave this out, so a
       * client can tell a filtered page from an unfiltered one and fall back to working the
       * snapshot out itself.
       */
      as_of: z.number().int().nonnegative().optional(),
    }),
  }),
  'GET /memory/items/:id': route({
    method: 'GET',
    path: '/memory/items/:id',
    owner: 'memory',
    auth: 'session',
    params: P.id,
    response: Memory,
  }),
  'POST /memory/items': route({
    method: 'POST',
    path: '/memory/items',
    owner: 'memory',
    auth: 'session',
    body: MemoryCreate,
    response: Memory,
    status: 201,
  }),
  'PATCH /memory/items/:id': route({
    method: 'PATCH',
    path: '/memory/items/:id',
    owner: 'memory',
    auth: 'session',
    params: P.id,
    body: MemoryUpdate,
    response: Memory,
  }),
  'DELETE /memory/items/:id': route({
    method: 'DELETE',
    path: '/memory/items/:id',
    owner: 'memory',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),
  'GET /memory/tags': route({
    method: 'GET',
    path: '/memory/tags',
    owner: 'memory',
    auth: 'session',
    query: z.object({ prefix: z.string().optional() }),
    response: z.object({ tags: z.array(TagCount) }),
  }),
  'GET /memory/insights': route({
    method: 'GET',
    path: '/memory/insights',
    owner: 'memory',
    auth: 'session',
    query: z.object({
      scope: z.enum(['global', 'thread', 'situational']).optional(),
      include_retired: QueryBool.optional(),
    }),
    response: z.object({ insights: z.array(Insight) }),
  }),
  'GET /memory/insights/:id': route({
    method: 'GET',
    path: '/memory/insights/:id',
    owner: 'memory',
    auth: 'session',
    params: P.id,
    response: Insight,
  }),
  'PATCH /memory/insights/:id': route({
    method: 'PATCH',
    path: '/memory/insights/:id',
    owner: 'memory',
    auth: 'session',
    params: P.id,
    body: InsightUpdate,
    response: Insight,
  }),
  'DELETE /memory/insights/:id': route({
    method: 'DELETE',
    path: '/memory/insights/:id',
    owner: 'memory',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),
  'GET /memory/custom-instructions': route({
    method: 'GET',
    path: '/memory/custom-instructions',
    owner: 'memory',
    auth: 'session',
    response: CustomInstructions,
  }),
  'PUT /memory/custom-instructions': route({
    method: 'PUT',
    path: '/memory/custom-instructions',
    owner: 'memory',
    auth: 'session',
    body: CustomInstructions,
    response: CustomInstructions,
  }),
  'GET /memory/entities': route({
    method: 'GET',
    path: '/memory/entities',
    owner: 'memory',
    auth: 'session',
    query: z.object({ q: z.string().optional(), kind: z.string().optional() }),
    response: z.object({ entities: z.array(Entity) }),
  }),
  'GET /memory/entities/:id': route({
    method: 'GET',
    path: '/memory/entities/:id',
    owner: 'memory',
    auth: 'session',
    params: P.id,
    response: EntityWithLinks,
  }),

  // ---- Map ---------------------------------------------------------------------------------
  'GET /map': route({
    method: 'GET',
    path: '/map',
    owner: 'map',
    auth: 'session',
    query: MapQuery,
    response: MapResponse,
  }),
  'GET /map/search': route({
    method: 'GET',
    path: '/map/search',
    owner: 'map',
    auth: 'session',
    query: MapSearchQuery,
    response: MapItemsResponse,
  }),
  'GET /map/items': route({
    method: 'GET',
    path: '/map/items',
    owner: 'map',
    auth: 'session',
    query: MapItemsQuery,
    response: MapItemsResponse,
  }),
  'GET /map/clusters/:id/items': route({
    method: 'GET',
    path: '/map/clusters/:id/items',
    owner: 'map',
    auth: 'session',
    params: P.id,
    query: z.object({ cursor: z.string().optional(), limit: QueryInt.optional() }),
    response: MapClusterItemsResponse,
  }),
  'POST /map/query': route({
    method: 'POST',
    path: '/map/query',
    owner: 'map',
    auth: 'session',
    body: MapQueryRequest,
    response: MapQueryResult,
  }),
  'POST /map/projects': route({
    method: 'POST',
    path: '/map/projects',
    owner: 'map',
    auth: 'session',
    body: MapProjectRequest,
    response: MapProjectResult,
    status: 201,
  }),

  /** Mood boards (M8). 201 when a board was created, 200 when the same title/project refreshed one. */
  'POST /map/moodboards': route({
    method: 'POST',
    path: '/map/moodboards',
    owner: 'map',
    auth: 'session',
    body: MoodboardCreate,
    response: MoodboardCreated,
    status: 201,
  }),
  'GET /map/moodboards': route({
    method: 'GET',
    path: '/map/moodboards',
    owner: 'map',
    auth: 'session',
    query: MoodboardsQuery,
    response: MoodboardList,
  }),
  'GET /map/moodboards/:id': route({
    method: 'GET',
    path: '/map/moodboards/:id',
    owner: 'map',
    auth: 'session',
    params: P.id,
    response: MoodboardResponse,
  }),
  'DELETE /map/moodboards/:id': route({
    method: 'DELETE',
    path: '/map/moodboards/:id',
    owner: 'map',
    auth: 'session',
    params: P.id,
    response: Ok,
  }),

  // ---- Dream ---------------------------------------------------------------------------------
  'GET /dreams': route({
    method: 'GET',
    path: '/dreams',
    owner: 'dream',
    auth: 'session',
    response: z.object({ status: DreamStatus, dreams: z.array(Dream), adapters: z.array(Adapter) }),
  }),
  'GET /dreams/pending-lessons': route({
    method: 'GET',
    path: '/dreams/pending-lessons',
    owner: 'dream',
    auth: 'session',
    response: z.object({ lessons: z.array(Lesson) }),
  }),
  'POST /lessons/:id/reject': route({
    method: 'POST',
    path: '/lessons/:id/reject',
    owner: 'dream',
    auth: 'session',
    params: P.id,
    response: Lesson,
  }),
  'POST /lessons/:id/restore': route({
    method: 'POST',
    path: '/lessons/:id/restore',
    owner: 'dream',
    auth: 'session',
    params: P.id,
    response: Lesson,
  }),
  'POST /adapters/:id/activate': route({
    method: 'POST',
    path: '/adapters/:id/activate',
    owner: 'dream',
    auth: 'session',
    params: P.id,
    response: DreamStatus,
    status: 202,
  }),
  'POST /adapters/reset': route({
    method: 'POST',
    path: '/adapters/reset',
    owner: 'dream',
    auth: 'session',
    response: DreamStatus,
    status: 202,
  }),
  'POST /dreams/run-now': route({
    method: 'POST',
    path: '/dreams/run-now',
    owner: 'dream',
    auth: 'session',
    response: DreamStatus,
    status: 202,
  }),
  'POST /dreams/wake': route({
    method: 'POST',
    path: '/dreams/wake',
    owner: 'dream',
    auth: 'session',
    response: DreamStatus,
    status: 202,
  }),
  'GET /dreams/settings': route({
    method: 'GET',
    path: '/dreams/settings',
    owner: 'dream',
    auth: 'session',
    response: DreamSettings,
  }),
  'PUT /dreams/settings': route({
    method: 'PUT',
    path: '/dreams/settings',
    owner: 'dream',
    auth: 'session',
    body: DreamSettings,
    response: DreamSettings,
  }),
  /** The smoke test (§4.7.3, `ot dream doctor`). Stops the core engine for minutes; 409 while dreaming. */
  'POST /dreams/doctor': route({
    method: 'POST',
    path: '/dreams/doctor',
    owner: 'dream',
    auth: 'session',
    body: DreamDoctorRequest,
    response: DreamDoctorResult,
  }),
  'GET /dreams/:id': route({
    method: 'GET',
    path: '/dreams/:id',
    owner: 'dream',
    auth: 'session',
    params: P.id,
    response: DreamDetail,
  }),

  // ---- Apps -------------------------------------------------------------------------------------
  'GET /apps/catalog': route({
    method: 'GET',
    path: '/apps/catalog',
    owner: 'apps',
    auth: 'session',
    query: z.object({ q: z.string().optional() }),
    response: z.object({ apps: z.array(CatalogEntry) }),
  }),
  'GET /apps': route({
    method: 'GET',
    path: '/apps',
    owner: 'apps',
    auth: 'session',
    response: z.object({ apps: z.array(App) }),
  }),
  /** Every source of context items (O10), removed apps and connections included. */
  'GET /apps/data': route({
    method: 'GET',
    path: '/apps/data',
    owner: 'apps',
    auth: 'session',
    response: DataSources,
  }),
  'POST /apps/bundles': route({
    method: 'POST',
    path: '/apps/bundles',
    owner: 'apps',
    auth: 'session',
    bodyKind: 'binary',
    accepts: ['application/x-tar', 'application/gzip', 'application/x-gzip'],
    response: AppBundleUploaded,
    status: 201,
  }),
  'POST /apps/install': route({
    method: 'POST',
    path: '/apps/install',
    owner: 'apps',
    auth: 'session',
    body: InstallRequest,
    response: InstallSession,
    status: 201,
  }),
  /** Redeploy an installed app in place (D9): new code and manifest, same connections and data. */
  'POST /apps/update': route({
    method: 'POST',
    path: '/apps/update',
    owner: 'apps',
    auth: 'session',
    body: AppUpdateRequest,
    response: AppUpdateResult,
  }),
  'GET /apps/install/:session': route({
    method: 'GET',
    path: '/apps/install/:session',
    owner: 'apps',
    auth: 'session',
    params: P.session,
    response: InstallSession,
  }),
  'DELETE /apps/install/:session': route({
    method: 'DELETE',
    path: '/apps/install/:session',
    owner: 'apps',
    auth: 'session',
    params: P.session,
    response: Ok,
  }),
  'POST /apps/install/:session/step': route({
    method: 'POST',
    path: '/apps/install/:session/step',
    owner: 'apps',
    auth: 'session',
    params: P.session,
    body: InstallStepAnswer,
    response: InstallSession,
  }),
  'DELETE /apps/:id': route({
    method: 'DELETE',
    path: '/apps/:id',
    owner: 'apps',
    auth: 'session',
    params: P.id,
    query: z.object({ purge_data: QueryBool.optional() }),
    response: Ok,
  }),
  /** Delete what an app (or its removed connections) brought in, keeping the app. */
  'DELETE /apps/:id/data': route({
    method: 'DELETE',
    path: '/apps/:id/data',
    owner: 'apps',
    auth: 'session',
    params: P.id,
    response: PurgeResult,
  }),
  'GET /apps/:id/update': route({
    method: 'GET',
    path: '/apps/:id/update',
    owner: 'apps',
    auth: 'session',
    params: P.id,
    response: AppUpdateInfo,
  }),
  'GET /apps/:id/connections': route({
    method: 'GET',
    path: '/apps/:id/connections',
    owner: 'apps',
    auth: 'session',
    params: P.id,
    response: z.object({ connections: z.array(Connection) }),
  }),
  'POST /apps/:id/connections': route({
    method: 'POST',
    path: '/apps/:id/connections',
    owner: 'apps',
    auth: 'session',
    params: P.id,
    body: ConnectionCreate,
    response: InstallSession,
    status: 201,
  }),
  'PATCH /connections/:id': route({
    method: 'PATCH',
    path: '/connections/:id',
    owner: 'apps',
    auth: 'session',
    params: P.id,
    body: ConnectionUpdate,
    response: Connection,
  }),
  'POST /connections/:id/reconnect': route({
    method: 'POST',
    path: '/connections/:id/reconnect',
    owner: 'apps',
    auth: 'session',
    params: P.id,
    response: InstallSession,
  }),
  /** Delete what a connection brought in, keeping the connection (O10). */
  'DELETE /connections/:id/data': route({
    method: 'DELETE',
    path: '/connections/:id/data',
    owner: 'apps',
    auth: 'session',
    params: P.id,
    response: PurgeResult,
  }),
  'DELETE /connections/:id': route({
    method: 'DELETE',
    path: '/connections/:id',
    owner: 'apps',
    auth: 'session',
    params: P.id,
    query: z.object({ purge_data: QueryBool.optional() }),
    response: Ok,
  }),
  'GET /oauth/callback': route({
    method: 'GET',
    path: '/oauth/callback',
    owner: 'apps',
    auth: 'none',
    query: OAuthCallbackQuery,
    responseKind: 'html',
  }),
  /**
   * The OAuth client ID metadata document (A6): authorization servers fetch it anonymously to
   * learn about the client whose `client_id` is its URL. Public client metadata only; 404 when
   * the box does not publish it (`server.oauth_client_metadata`).
   */
  'GET /oauth/client-metadata.json': route({
    method: 'GET',
    path: '/oauth/client-metadata.json',
    owner: 'apps',
    auth: 'none',
    response: z.record(z.string(), z.unknown()),
  }),
  'POST /apps/context': route({
    method: 'POST',
    path: '/apps/context',
    owner: 'apps',
    auth: 'app_token',
    body: AppContextSubmit,
    response: z.object({ id: Id, deduped: z.boolean() }),
    status: 202,
  }),
  'GET /permissions/global': route({
    method: 'GET',
    path: '/permissions/global',
    owner: 'apps',
    auth: 'session',
    response: GlobalPermissionSetting,
  }),
  'PUT /permissions/global': route({
    method: 'PUT',
    path: '/permissions/global',
    owner: 'apps',
    auth: 'session',
    body: GlobalPermissionSetting,
    response: GlobalPermissionSetting,
  }),
  'GET /browser/vnc': route({
    method: 'GET',
    path: '/browser/vnc',
    owner: 'browser',
    auth: 'session',
    query: z.object({ profile: z.string(), url: z.string().optional() }),
    responseKind: 'html',
  }),
  /** Launch a headed browser sign-in session (CSRF-protected POST; issues a short-lived WS token). */
  'POST /browser/vnc/start': route({
    method: 'POST',
    path: '/browser/vnc/start',
    owner: 'browser',
    auth: 'session',
    body: z.object({ profile: z.string().min(1).max(64), url: z.string().max(4096).optional() }),
    response: z.object({
      token: z.string().min(1),
      profile: z.string(),
      ws_path: z.string(),
      expires_at: Timestamp,
    }),
  }),

  // ---- Browser profiles (Settings → Browser) -------------------------------------------------
  'GET /browser/profiles': route({
    method: 'GET',
    path: '/browser/profiles',
    owner: 'browser',
    auth: 'session',
    response: BrowserProfiles,
  }),
  'DELETE /browser/profiles/:profile': route({
    method: 'DELETE',
    path: '/browser/profiles/:profile',
    owner: 'browser',
    auth: 'session',
    params: P.profile,
    response: Ok,
  }),
  /** Allow the agent to drive a profile on a site (a host name and its subdomains). */
  'PUT /browser/profiles/:profile/sites': route({
    method: 'PUT',
    path: '/browser/profiles/:profile/sites',
    owner: 'browser',
    auth: 'session',
    params: P.profile,
    body: SiteGrantRequest,
    response: ProfileAccessResponse,
  }),
  'DELETE /browser/profiles/:profile/sites/:site': route({
    method: 'DELETE',
    path: '/browser/profiles/:profile/sites/:site',
    owner: 'browser',
    auth: 'session',
    params: P.profile.extend({ site: z.string().min(1).max(2048) }),
    response: ProfileAccessResponse,
  }),

  // ---- Self-authored tools and skills (sandbox, Settings → Tools) ------------------------------
  'GET /sandbox/tools': route({
    method: 'GET',
    path: '/sandbox/tools',
    owner: 'sandbox',
    auth: 'session',
    response: z.object({ tools: z.array(UserTool) }),
  }),
  'GET /sandbox/tools/:name': route({
    method: 'GET',
    path: '/sandbox/tools/:name',
    owner: 'sandbox',
    auth: 'session',
    params: P.toolName,
    response: UserToolDetail,
  }),
  'PATCH /sandbox/tools/:name': route({
    method: 'PATCH',
    path: '/sandbox/tools/:name',
    owner: 'sandbox',
    auth: 'session',
    params: P.toolName,
    body: UserToolPatch,
    response: z.object({ tool: UserTool }),
  }),
  'DELETE /sandbox/tools/:name': route({
    method: 'DELETE',
    path: '/sandbox/tools/:name',
    owner: 'sandbox',
    auth: 'session',
    params: P.toolName,
    response: Ok,
  }),
  'GET /sandbox/skills': route({
    method: 'GET',
    path: '/sandbox/skills',
    owner: 'sandbox',
    auth: 'session',
    response: z.object({ skills: z.array(SkillInfo) }),
  }),

  // ---- Speech ------------------------------------------------------------------------------------
  'POST /speech/transcribe': route({
    method: 'POST',
    path: '/speech/transcribe',
    owner: 'speech',
    auth: 'session',
    bodyKind: 'binary',
    accepts: ['audio/webm', 'audio/ogg', 'audio/wav', 'audio/mp4'],
    response: Transcript,
  }),
  'POST /speech/tts': route({
    method: 'POST',
    path: '/speech/tts',
    owner: 'speech',
    auth: 'session',
    body: TtsRequest,
    responseKind: 'binary',
  }),
  'GET /meetings': route({
    method: 'GET',
    path: '/meetings',
    owner: 'speech',
    auth: 'session',
    query: MeetingsQuery,
    response: z.object({ meetings: z.array(Meeting) }),
  }),
  'GET /meetings/:id': route({
    method: 'GET',
    path: '/meetings/:id',
    owner: 'speech',
    auth: 'session',
    params: P.id,
    response: Meeting,
  }),
  'GET /meetings/:id/transcript': route({
    method: 'GET',
    path: '/meetings/:id/transcript',
    owner: 'speech',
    auth: 'session',
    params: P.id,
    query: MeetingTranscriptQuery,
    response: Transcript,
  }),
  'POST /meetings': route({
    method: 'POST',
    path: '/meetings',
    owner: 'speech',
    auth: 'session',
    body: MeetingCreate,
    response: Meeting,
    status: 201,
  }),
  'POST /meetings/:id/audio': route({
    method: 'POST',
    path: '/meetings/:id/audio',
    owner: 'speech',
    auth: 'session',
    params: P.id,
    query: MeetingAudioQuery,
    bodyKind: 'binary',
    accepts: ['audio/webm', 'audio/ogg', 'audio/wav'],
    response: MeetingAudioAck,
  }),
  'POST /meetings/:id/end': route({
    method: 'POST',
    path: '/meetings/:id/end',
    owner: 'speech',
    auth: 'session',
    params: P.id,
    response: MeetingEndResponse,
  }),

  // ---- System ------------------------------------------------------------------------------------
  'GET /system/status': route({
    method: 'GET',
    path: '/system/status',
    owner: 'server',
    auth: 'session',
    response: SystemStatus,
  }),
  'GET /system/profile': route({
    method: 'GET',
    path: '/system/profile',
    owner: 'server',
    auth: 'session',
    response: ProfileSetting,
  }),
  'PUT /system/profile': route({
    method: 'PUT',
    path: '/system/profile',
    owner: 'server',
    auth: 'session',
    body: ProfileSetting,
    response: ProfileSetting,
    status: 202,
  }),
  'POST /system/airgap': route({
    method: 'POST',
    path: '/system/airgap',
    owner: 'server',
    auth: 'session',
    body: ToggleRequest,
    response: AirgapVerify,
  }),
  'GET /system/airgap/verify': route({
    method: 'GET',
    path: '/system/airgap/verify',
    owner: 'server',
    auth: 'session',
    response: AirgapVerify,
  }),
  'POST /system/remote': route({
    method: 'POST',
    path: '/system/remote',
    owner: 'server',
    auth: 'session',
    body: RemoteRequest,
    response: RemoteStatus,
  }),
  'GET /system/remote': route({
    method: 'GET',
    path: '/system/remote',
    owner: 'server',
    auth: 'session',
    response: RemoteStatus,
  }),
  'GET /system/updates': route({
    method: 'GET',
    path: '/system/updates',
    owner: 'server',
    auth: 'session',
    response: UpdateInfo,
  }),
  'POST /system/updates/apply': route({
    method: 'POST',
    path: '/system/updates/apply',
    owner: 'server',
    auth: 'session',
    response: UpdateInfo,
    status: 202,
  }),
  /** "Check now": asks for the latest release even with the daily check off (never in air-gap). */
  'POST /system/updates/check': route({
    method: 'POST',
    path: '/system/updates/check',
    owner: 'server',
    auth: 'session',
    response: UpdateInfo,
  }),
  /** Start downloading the latest release in the background (`downloading` in the answer). */
  'POST /system/updates/download': route({
    method: 'POST',
    path: '/system/updates/download',
    owner: 'server',
    auth: 'session',
    response: UpdateInfo,
    status: 202,
  }),
  /** Free space on the disk that holds the data directory. */
  'GET /system/storage': route({
    method: 'GET',
    path: '/system/storage',
    owner: 'server',
    auth: 'session',
    response: StorageStatus,
  }),
  'POST /system/backup': route({
    method: 'POST',
    path: '/system/backup',
    owner: 'server',
    auth: 'session',
    response: BackupResult,
  }),
  'POST /system/export': route({
    method: 'POST',
    path: '/system/export',
    owner: 'server',
    auth: 'session',
    response: ExportResult,
  }),
  /** One-time download of an export (`ExportResult.download_url`, valid for an hour). */
  'GET /system/exports/:token': route({
    method: 'GET',
    path: '/system/exports/:token',
    owner: 'server',
    auth: 'session',
    params: z.object({ token: z.string().min(16).max(128) }),
    responseKind: 'binary',
  }),
  'GET /system/backups': route({
    method: 'GET',
    path: '/system/backups',
    owner: 'server',
    auth: 'session',
    response: z.object({
      backups: z.array(BackupFile),
      /** The last staged restore a start applied or refused (null: none yet). Absent from older cores. */
      last_restore: RestoreOutcome.nullable().optional(),
    }),
  }),
  /** Credential-level (a browser session or an `admin` key). Core restarts after answering. */
  'POST /system/restore': route({
    method: 'POST',
    path: '/system/restore',
    owner: 'server',
    auth: 'session',
    body: RestoreRequest,
    response: RestoreResult,
    status: 202,
  }),
  'GET /system/logs': route({
    method: 'GET',
    path: '/system/logs',
    owner: 'server',
    auth: 'session',
    query: LogsQuery,
    response: LogsResponse,
  }),
  /**
   * LAN local CA certificate (Settings → Remote → CA download, `ot login`/`ot connect`
   * `--ca-fingerprint` / `--fetch-ca`). Public: a CA certificate holds no secret, and a client
   * that does not trust the box yet must be able to fetch it. The body is exactly one PEM
   * certificate; clients confirm it out of band against RemoteStatus.lan_ca_sha256 (shown in
   * Settings → Remote, by `ot remote status`, and by `ot status` run on the box, which reads the
   * CA from disk without a login) and pin only that one certificate.
   */
  'GET /system/lan/ca.crt': route({
    method: 'GET',
    path: '/system/lan/ca.crt',
    owner: 'server',
    auth: 'none',
    responseKind: 'binary',
  }),
  'POST /system/factory-reset': route({
    method: 'POST',
    path: '/system/factory-reset',
    owner: 'server',
    auth: 'session',
    body: FactoryResetRequest,
    response: Ok,
    status: 202,
  }),
  'GET /settings': route({
    method: 'GET',
    path: '/settings',
    owner: 'server',
    auth: 'session',
    response: SettingsSchema,
  }),
  'PUT /settings': route({
    method: 'PUT',
    path: '/settings',
    owner: 'server',
    auth: 'session',
    body: SettingsPatch,
    response: SettingsSchema,
  }),
  /** Vault-backed secrets (SecretKey). Credential-level: a browser session or an `admin` key. */
  'GET /secrets': route({
    method: 'GET',
    path: '/secrets',
    owner: 'server',
    auth: 'session',
    response: z.object({ secrets: z.array(SecretStatus) }),
  }),
  'PUT /secrets/:key': route({
    method: 'PUT',
    path: '/secrets/:key',
    owner: 'server',
    auth: 'session',
    params: z.object({ key: SecretKey }),
    body: SecretValue,
    response: SecretStatus,
  }),
  'DELETE /secrets/:key': route({
    method: 'DELETE',
    path: '/secrets/:key',
    owner: 'server',
    auth: 'session',
    params: z.object({ key: SecretKey }),
    response: Ok,
  }),

  // ---- Ambient -------------------------------------------------------------------------------------
  /** `+` menu "LEDs off" and Settings → Ambient preview. */
  'POST /ambient': route({
    method: 'POST',
    path: '/ambient',
    owner: 'ambient',
    auth: 'session',
    body: AmbientSetArgs,
    response: AmbientStatus,
  }),

  // ---- Shortcuts -------------------------------------------------------------------------------------
  'POST /shortcuts/ask': route({
    method: 'POST',
    path: '/shortcuts/ask',
    owner: 'server',
    auth: 'scope:shortcuts',
    body: ShortcutAskRequest,
    response: ShortcutTextResponse,
  }),
  'GET /shortcuts/summary': route({
    method: 'GET',
    path: '/shortcuts/summary',
    owner: 'server',
    auth: 'scope:shortcuts',
    response: ShortcutTextResponse,
  }),

  // ---- Events ------------------------------------------------------------------------------------------
  'GET /events': route({
    method: 'GET',
    path: '/events',
    owner: 'server',
    auth: 'session',
    query: EventsQuery,
    responseKind: 'sse',
  }),
} as const satisfies Record<string, RouteDef>;

export type RouteKey = keyof typeof routes;
export const API_PREFIX = '/api';

/** Multipart field name of `POST /attachments` (one file per part). */
export const ATTACHMENT_FORM_FIELD = 'file';
/** Max body of `POST /apps/bundles`. */
export const APP_BUNDLE_UPLOAD_LIMIT = APP_BUNDLE_MAX_BYTES;

/**
 * Routes that manage credentials, box security posture, apps, engines, or box data: a browser
 * session or an API key with the `admin` scope only, never a plain `api` key (a leaked automation
 * key cannot mint keys, drop air-gap, install/update apps, elevate permissions, export/restore
 * data, or disrupt engines). Matched by `(method, path)` in server auth middleware.
 */
export const CREDENTIAL_ROUTE_KEYS = [
  'POST /auth/passphrase',
  'GET /auth/passkeys',
  'DELETE /auth/passkeys/:id',
  'POST /auth/passkey/register/options',
  'POST /auth/passkey/register/verify',
  'POST /auth/recovery-codes',
  'GET /api-keys',
  'POST /api-keys',
  'DELETE /api-keys/:id',
  'DELETE /devices/:id',
  'PUT /settings',
  'GET /secrets',
  'PUT /secrets/:key',
  'DELETE /secrets/:key',
  'PUT /permissions/global',
  'PATCH /connections/:id',
  'POST /connections/:id/reconnect',
  'DELETE /connections/:id',
  'DELETE /connections/:id/data',
  'POST /apps/bundles',
  'POST /apps/install',
  'POST /apps/install/:session/step',
  'DELETE /apps/install/:session',
  'POST /apps/update',
  'DELETE /apps/:id',
  'DELETE /apps/:id/data',
  'POST /apps/:id/connections',
  'DELETE /browser/profiles/:profile',
  'PUT /browser/profiles/:profile/sites',
  'DELETE /browser/profiles/:profile/sites/:site',
  'PATCH /sandbox/tools/:name',
  'DELETE /sandbox/tools/:name',
  'POST /dreams/doctor',
  'POST /dreams/run-now',
  'POST /dreams/wake',
  'PUT /dreams/settings',
  'POST /adapters/:id/activate',
  'POST /adapters/reset',
  'POST /long-jobs',
  'POST /long-jobs/:id/cancel',
  'GET /server-tasks/policy',
  'PUT /server-tasks/policy',
  'POST /server-tasks/stop-all',
  'DELETE /server-tasks/rules/:id',
  'GET /server-tasks',
  'POST /server-tasks',
  'GET /server-tasks/:id',
  'POST /server-tasks/:id/approve',
  'POST /server-tasks/:id/reject',
  'POST /server-tasks/:id/cancel',
  'POST /server-tasks/:id/undo',
  'GET /models/custom',
  'DELETE /models/custom/:id',
  'PUT /system/profile',
  'POST /system/airgap',
  'POST /system/remote',
  'POST /system/updates/apply',
  'POST /system/updates/check',
  'POST /system/updates/download',
  'POST /system/backup',
  'POST /system/export',
  'GET /system/exports/:token',
  'POST /system/restore',
  'GET /system/logs',
  'POST /system/factory-reset',
] as const satisfies readonly RouteKey[];

/** OpenAI-compatible routes, mounted at `/v1` and aliased at `/if2/v1` (not under /api). */
export const openaiRoutes = {
  'GET /v1/models': route({
    method: 'GET',
    path: '/v1/models',
    owner: 'server',
    auth: 'scope:infer',
    response: OpenAIModelsResponse,
  }),
  'POST /v1/chat/completions': route({
    method: 'POST',
    path: '/v1/chat/completions',
    owner: 'server',
    auth: 'scope:infer',
    body: OpenAIChatCompletionRequest,
    responseKind: 'json',
  }),
  'POST /v1/embeddings': route({
    method: 'POST',
    path: '/v1/embeddings',
    owner: 'server',
    auth: 'scope:infer',
    body: OpenAIEmbeddingsRequest,
    response: OpenAIEmbeddingsResponse,
  }),
} as const satisfies Record<string, RouteDef>;
export const OPENAI_ALIAS_PREFIX = '/if2';

/** MCP server tools exposed at `/mcp` (scope `mcp`, §3.4). */
export const MCP_SERVER_TOOLS = [
  'convo_send',
  'convo_history',
  'memory_search',
  'memory_write',
  'home_cards',
  'schedule_create',
] as const;
export type McpServerTool = (typeof MCP_SERVER_TOOLS)[number];

// ---- Type helpers ------------------------------------------------------------------------------------

type InferOr<T, Fallback> = T extends z.ZodType ? z.infer<T> : Fallback;
type InputOr<T, Fallback> = T extends z.ZodType ? z.input<T> : Fallback;

export type RouteParams<K extends RouteKey> = InputOr<
  (typeof routes)[K] extends { params: infer P } ? P : undefined,
  undefined
>;
export type RouteQuery<K extends RouteKey> = InputOr<
  (typeof routes)[K] extends { query: infer Q } ? Q : undefined,
  undefined
>;
/** Request body as the client sends it (pre-defaults). */
export type RouteBody<K extends RouteKey> = InputOr<
  (typeof routes)[K] extends { body: infer B } ? B : undefined,
  undefined
>;
/** Parsed request body as the server sees it. */
export type RouteBodyParsed<K extends RouteKey> = InferOr<
  (typeof routes)[K] extends { body: infer B } ? B : undefined,
  undefined
>;
export type RouteResponse<K extends RouteKey> = InferOr<
  (typeof routes)[K] extends { response: infer R } ? R : undefined,
  unknown
>;

/** Substitute `:param` segments in a route path. */
export function buildPath(path: string, params: Record<string, string | number> = {}): string {
  return path.replace(/:([a-zA-Z_]+)/g, (_, name: string) => {
    const v = params[name];
    if (v === undefined) throw new Error(`missing path param :${name} for ${path}`);
    return encodeURIComponent(String(v));
  });
}
