import { z } from 'zod';
import { Id, Sha256, ThreadId, TimeOfDay, Timestamp, Urgency } from './common.js';
import { EngineProfile } from './config.js';
import { RunTrigger } from './convo.js';
import { DreamMode } from './dream.js';
import { EngineStatus, SlotState } from './inference.js';

// ---------------------------------------------------------------------------
// Auth, sessions, devices, API keys (§1.6 D7, §3.3, §3.4 Auth and devices)
// ---------------------------------------------------------------------------

export const CredentialKind = z.enum(['passphrase', 'passkey', 'recovery', 'api_key']);
export type CredentialKind = z.infer<typeof CredentialKind>;

export const ApiKeyScope = z.enum(['infer', 'mcp', 'shortcuts', 'api', 'admin']);
export type ApiKeyScope = z.infer<typeof ApiKeyScope>;

export const Passphrase = z.string().min(10).max(1024);

export const SetupRequest = z.object({
  passphrase: Passphrase,
  device_name: z.string().min(1).max(100),
  user_name: z.string().max(100).optional(),
  assistant_name: z.string().max(60).optional(),
  timezone: z.string().optional(),
});
export type SetupRequest = z.infer<typeof SetupRequest>;

export const SessionInfo = z.object({ device_id: Id, expires_at: Timestamp });
export type SessionInfo = z.infer<typeof SessionInfo>;

export const SetupResponse = z.object({
  session: SessionInfo,
  /** 10 one-time recovery codes; shown once, must be confirmed (§5.3 Onboarding). */
  recovery_codes: z.array(z.string()).length(10),
});
export type SetupResponse = z.infer<typeof SetupResponse>;

export const LoginRequest = z.object({ passphrase: z.string().min(1), device_name: z.string().max(100).optional() });
export type LoginRequest = z.infer<typeof LoginRequest>;

export const RecoveryRequest = z.object({
  code: z.string().min(1),
  new_passphrase: Passphrase,
  device_name: z.string().max(100).optional(),
});
export type RecoveryRequest = z.infer<typeof RecoveryRequest>;

export const RecoveryResponse = z.object({ session: SessionInfo, recovery_codes: z.array(z.string()) });
export type RecoveryResponse = z.infer<typeof RecoveryResponse>;

/** WebAuthn JSON (simplewebauthn shapes) — passed through opaquely. */
export const WebAuthnJSON = z.record(z.string(), z.unknown());
export const PasskeyOptionsRequest = z.object({ label: z.string().optional() });
export const PasskeyVerifyRequest = z.object({
  response: WebAuthnJSON,
  label: z.string().optional(),
  device_name: z.string().optional(),
});
export const PasskeyVerifyResponse = z.object({
  verified: z.boolean(),
  session: SessionInfo.optional(),
  credential_id: Id.optional(),
});
export type PasskeyVerifyRequest = z.infer<typeof PasskeyVerifyRequest>;
export type PasskeyVerifyResponse = z.infer<typeof PasskeyVerifyResponse>;

/** Settings → Account: a registered passkey (`GET /auth/passkeys`). */
export const Passkey = z.object({
  id: Id,
  label: z.string().nullable(),
  device_id: Id.nullable(),
  created_at: Timestamp,
  last_used_at: Timestamp.nullable(),
});
export type Passkey = z.infer<typeof Passkey>;

/** `POST /auth/passphrase`: change the passphrase (requires the current one). */
export const PassphraseChange = z.object({ current: z.string().min(1), new: Passphrase });
export type PassphraseChange = z.infer<typeof PassphraseChange>;

/** `POST /auth/recovery-codes`: regenerate; invalidates all previous codes, shown once. */
export const RecoveryCodesResponse = z.object({ recovery_codes: z.array(z.string()).length(10) });
export type RecoveryCodesResponse = z.infer<typeof RecoveryCodesResponse>;

export const AuthStatus = z.object({
  setup_complete: z.boolean(),
  authenticated: z.boolean(),
  device_id: Id.nullable(),
});
export type AuthStatus = z.infer<typeof AuthStatus>;

export const Device = z.object({
  id: Id,
  name: z.string(),
  user_agent: z.string().nullable(),
  has_push: z.boolean(),
  notify: z.boolean(),
  current: z.boolean().optional(),
  created_at: Timestamp,
  last_seen_at: Timestamp.nullable(),
});
export type Device = z.infer<typeof Device>;

/**
 * `POST /presence`: the PWA pings while it is in the foreground (every PRESENCE_PING_MS, plus on
 * visibilitychange) with the thread it is showing. The server forwards it to
 * AgentApi.notePresence (unread bookkeeping, §4.1) and, when foreground, to
 * DreamApi.noteActivity('pwa') (idle detection, §4.7.1).
 */
export const PresencePing = z.object({
  /** Defaults to the session's device. */
  device_id: Id.optional(),
  foreground: z.boolean(),
  /** Thread currently on screen (Convo view or a card's mini-thread); omitted elsewhere. */
  thread_id: ThreadId.optional(),
});
export type PresencePing = z.infer<typeof PresencePing>;
export const PRESENCE_PING_MS = 30_000;
/** A device counts as viewing its thread_id until this long after its last foreground ping. */
export const PRESENCE_TTL_MS = 90_000;

/** Sources of user activity that reset Dream's idle timer (§4.7.1). */
export const ActivitySource = z.enum(['user_message', 'pwa', 'v1', 'api']);
export type ActivitySource = z.infer<typeof ActivitySource>;

export const DeviceUpdate = z.object({ name: z.string().min(1).optional(), notify: z.boolean().optional() });
export type DeviceUpdate = z.infer<typeof DeviceUpdate>;

/** Browser PushSubscription.toJSON(). */
export const PushSubscriptionJSON = z.object({
  endpoint: z.string().url(),
  expirationTime: z.number().nullable().optional(),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
});
export type PushSubscriptionJSON = z.infer<typeof PushSubscriptionJSON>;

export const VapidResponse = z.object({ public_key: z.string() });
export type VapidResponse = z.infer<typeof VapidResponse>;

export const ApiKey = z.object({
  id: Id,
  label: z.string(),
  scopes: z.array(ApiKeyScope),
  prefix: z.string(),
  created_at: Timestamp,
  last_used_at: Timestamp.nullable(),
  revoked_at: Timestamp.nullable(),
});
export type ApiKey = z.infer<typeof ApiKey>;

export const ApiKeyCreate = z.object({ label: z.string().min(1).max(100), scopes: z.array(ApiKeyScope).min(1) });
export type ApiKeyCreate = z.infer<typeof ApiKeyCreate>;

/** The full key is returned exactly once. */
export const ApiKeyCreated = ApiKey.extend({ key: z.string() });
export type ApiKeyCreated = z.infer<typeof ApiKeyCreated>;

// ---------------------------------------------------------------------------
// Notifications and push (§3.5, notify package)
// ---------------------------------------------------------------------------

export const NotificationDraft = z.object({
  title: z.string().min(1),
  body: z.string().default(''),
  urgency: Urgency.default('normal'),
  /** Path or absolute URL opened on click (e.g. `/convo?node=123`). */
  link: z.string().optional(),
  /** Dedupe tag (10-minute window per tag), e.g. `card:abc`. */
  tag: z.string().optional(),
  badge: z.number().int().nonnegative().optional(),
  /** Restrict to channels; default all eligible. */
  channels: z.array(z.enum(['push', 'telegram', 'ntfy'])).optional(),
});
export type NotificationDraft = z.input<typeof NotificationDraft>;

/** Declarative Web Push payload (§3.5). */
export const DeclarativePushPayload = z.object({
  web_push: z.literal(8030),
  notification: z.object({
    title: z.string(),
    body: z.string().optional(),
    navigate: z.string(),
    tag: z.string().optional(),
    silent: z.boolean().optional(),
  }),
  app_badge: z.string().optional(),
});
export type DeclarativePushPayload = z.infer<typeof DeclarativePushPayload>;

export const QuietHours = z.object({ enabled: z.boolean(), start: TimeOfDay, end: TimeOfDay });
export type QuietHours = z.infer<typeof QuietHours>;

// ---------------------------------------------------------------------------
// Ambient (§1.7 O7)
// ---------------------------------------------------------------------------

export const AmbientState = z.enum(['idle', 'thinking', 'attention', 'dreaming', 'off']);
export type AmbientState = z.infer<typeof AmbientState>;

export const AmbientSetArgs = z.object({
  state: AmbientState.optional(),
  theme: z.string().optional(),
  /** Revert after this time. */
  until: Timestamp.optional(),
});
export type AmbientSetArgs = z.infer<typeof AmbientSetArgs>;

/** `POST /ambient` response: the light state now in effect. */
export const AmbientStatus = z.object({
  state: AmbientState,
  theme: z.string().nullable(),
  until: Timestamp.nullable(),
});
export type AmbientStatus = z.infer<typeof AmbientStatus>;

// ---------------------------------------------------------------------------
// Speech and meetings (§1.2 C7, §1.5 A21, §3.4 Speech)
// ---------------------------------------------------------------------------

export const TranscriptSegment = z.object({
  start_ms: z.number().int(),
  end_ms: z.number().int(),
  text: z.string(),
  speaker: z.string().optional(),
});
export type TranscriptSegment = z.infer<typeof TranscriptSegment>;

export const Transcript = z.object({
  text: z.string(),
  segments: z.array(TranscriptSegment),
  language: z.string().optional(),
  duration_ms: z.number().int().optional(),
});
export type Transcript = z.infer<typeof Transcript>;

export const TtsRequest = z.object({
  text: z.string().min(1).max(10_000),
  voice: z.string().optional(),
  speed: z.number().min(0.5).max(2).optional(),
});
export type TtsRequest = z.infer<typeof TtsRequest>;

export const MeetingMode = z.enum(['in_person', 'online']);
export type MeetingMode = z.infer<typeof MeetingMode>;

export const Meeting = z.object({
  id: Id,
  title: z.string().nullable(),
  mode: MeetingMode,
  thread_id: ThreadId.nullable(),
  audio_attachment_id: Sha256.nullable(),
  started_at: Timestamp,
  ended_at: Timestamp.nullable(),
  summary: z.string().nullable(),
});
export type Meeting = z.infer<typeof Meeting>;

export const MeetingCreate = z.object({
  title: z.string().optional(),
  mode: MeetingMode,
  calendar_event_id: z.string().optional(),
});
export type MeetingCreate = z.infer<typeof MeetingCreate>;

/** Query for `POST /meetings/:id/audio` (raw audio body, ordered by seq). */
export const MeetingAudioQuery = z.object({ seq: z.coerce.number().int().nonnegative() });
export const MeetingAudioAck = z.object({ seq: z.number().int(), partial: Transcript.optional() });
export type MeetingAudioAck = z.infer<typeof MeetingAudioAck>;

export const MeetingEndResponse = z.object({ meeting: Meeting, summary_run_id: Id.nullable() });
export type MeetingEndResponse = z.infer<typeof MeetingEndResponse>;

// ---------------------------------------------------------------------------
// System (§3.4 System, §6)
// ---------------------------------------------------------------------------

export const LatencyPercentiles = z.object({
  p50_ms: z.number(),
  p90_ms: z.number(),
  p99_ms: z.number(),
  n: z.number().int(),
});

export const SystemStatus = z.object({
  version: z.string(),
  uptime_s: z.number(),
  profile: EngineProfile,
  engines: z.array(EngineStatus),
  slots: z.array(SlotState),
  tok_s: z.object({ prefill: z.number().nullable(), decode: z.number().nullable() }),
  memory: z.object({
    total_bytes: z.number(),
    used_bytes: z.number(),
    gtt_total_bytes: z.number().nullable(),
    gtt_used_bytes: z.number().nullable(),
  }),
  dream_mode: DreamMode,
  airgap: z.boolean(),
  remote: z.object({ on: z.boolean(), url: z.string().nullable() }),
  /** O9: task-completion latency per run trigger. */
  latency: z.partialRecord(RunTrigger, LatencyPercentiles),
  jobs: z.object({ queued: z.number().int(), running: z.number().int(), failed_24h: z.number().int() }),
});
export type SystemStatus = z.infer<typeof SystemStatus>;

export const ProfileSetting = z.object({ profile: EngineProfile });
export type ProfileSetting = z.infer<typeof ProfileSetting>;

export const ToggleRequest = z.object({ on: z.boolean() });
export type ToggleRequest = z.infer<typeof ToggleRequest>;

export const AirgapVerify = z.object({
  on: z.boolean(),
  nft_loaded: z.boolean(),
  drop_packets: z.number().int(),
  drop_bytes: z.number().int(),
  test_connect: z.object({ target: z.string(), blocked: z.boolean(), detail: z.string().optional() }),
  disabled_features: z.array(z.string()),
});
export type AirgapVerify = z.infer<typeof AirgapVerify>;

export const RemoteRequest = z.object({ on: z.boolean(), login_server: z.string().url().optional() });
export type RemoteRequest = z.infer<typeof RemoteRequest>;

export const RemoteStatus = z.object({
  on: z.boolean(),
  tailscale: z.enum(['not_installed', 'needs_login', 'stopped', 'running']),
  url: z.string().nullable(),
  login_url: z.string().nullable(),
  lan_url: z.string().nullable(),
});
export type RemoteStatus = z.infer<typeof RemoteStatus>;

export const UpdateInfo = z.object({
  current: z.string(),
  latest: z.string().nullable(),
  available: z.boolean(),
  downloaded: z.boolean(),
  notes: z.string().nullable(),
  checked_at: Timestamp.nullable(),
  enabled: z.boolean(),
});
export type UpdateInfo = z.infer<typeof UpdateInfo>;

export const BackupResult = z.object({ path: z.string(), bytes: z.number().int(), created_at: Timestamp });
export type BackupResult = z.infer<typeof BackupResult>;

/** `POST /system/export` (Settings → Privacy → data export): a tarball of the user's data. */
export const ExportResult = z.object({
  path: z.string(),
  bytes: z.number().int(),
  created_at: Timestamp,
  /** One-time download path under /api (binary). */
  download_url: z.string().nullable(),
});
export type ExportResult = z.infer<typeof ExportResult>;

/** `GET /system/logs?tail=&unit=` (Settings → System → logs tail; `ot logs`). */
export const LogsQuery = z.object({
  tail: z.coerce.number().int().min(1).max(5000).default(200),
  /** systemd unit, e.g. `opentruffle-core`, `ot-llm-core`; default the core service. */
  unit: z.string().optional(),
});
export type LogsQuery = z.input<typeof LogsQuery>;
export const LogsResponse = z.object({ unit: z.string(), lines: z.array(z.string()) });
export type LogsResponse = z.infer<typeof LogsResponse>;

export const FactoryResetRequest = z.object({ keep_models: z.boolean().default(true), confirm: z.literal('RESET') });
export type FactoryResetRequest = z.input<typeof FactoryResetRequest>;

// ---------------------------------------------------------------------------
// Shortcuts (§1.6 D5)
// ---------------------------------------------------------------------------

export const ShortcutAskRequest = z.object({ text: z.string().min(1) });
export const ShortcutTextResponse = z.object({ text: z.string() });
export type ShortcutAskRequest = z.infer<typeof ShortcutAskRequest>;
export type ShortcutTextResponse = z.infer<typeof ShortcutTextResponse>;

// ---------------------------------------------------------------------------
// Jobs (§3.3 jobs) — durable queue rows
// ---------------------------------------------------------------------------

export const JobState = z.enum(['queued', 'running', 'done', 'failed', 'cancelled']);
export type JobState = z.infer<typeof JobState>;

export const Job = z.object({
  id: Id,
  type: z.string(),
  payload: z.unknown(),
  priority: z.number().int(),
  state: JobState,
  run_at: Timestamp,
  attempts: z.number().int().nonnegative(),
  max_attempts: z.number().int().positive(),
  locked_until: Timestamp.nullable(),
  dedupe_key: z.string().nullable(),
  result: z.unknown().nullable(),
  error: z.string().nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
});
export type Job = z.infer<typeof Job>;

/** Well-known job types used across packages. */
export const JOB_TYPES = {
  memoryReflect: 'memory.reflect',
  memoryEmbed: 'memory.embed',
  memorySweep: 'memory.sweep',
  memoryWeeklyReview: 'memory.weekly_review',
  captionImage: 'memory.caption',
  triage: 'proactive.triage',
  proactiveRun: 'proactive.run',
  cardCuration: 'proactive.curate',
  onboardingResearch: 'proactive.onboarding_research',
  compaction: 'agent.compact',
  mapRebuild: 'map.rebuild',
  dreamTick: 'dream.tick',
  backup: 'system.backup',
  updateCheck: 'system.update_check',
  appUpdateCheck: 'apps.update_check',
  /** Payload AppCycleJobPayload; enqueued by proactive for `{type:'app_cycle'}` schedule actions, handled by apps. */
  appCycle: 'apps.cycle',
  toolIndexRefresh: 'apps.tool_index_refresh',
} as const;

/**
 * `JOB_TYPES.appCycle` payload. Proactive's scheduler does not call apps directly: a schedule
 * action `{type:'app_cycle', connection_id?}` enqueues this job (dedupe key
 * `apps.cycle:<connection_id ?? app_id>`), and apps registers the handler, which calls
 * AppsApi.runCycle for the connection (or every enabled connection of `app_id`).
 */
export const AppCycleJobPayload = z.object({
  connection_id: Id.optional(),
  app_id: z.string().optional(),
  schedule_id: Id.optional(),
});
export type AppCycleJobPayload = z.infer<typeof AppCycleJobPayload>;
