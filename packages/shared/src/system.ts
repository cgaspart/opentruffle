import { z } from 'zod';
import { Id, QueryBool, Sha256, ThreadId, TimeOfDay, Timestamp, Urgency } from './common.js';
import { EngineProfile } from './config.js';
import { RunTrigger } from './convo.js';
import { DreamMode } from './dream.js';
import { EngineStatus, SlotState } from './inference.js';
import { LongContextState } from './long-jobs.js';

// ---------------------------------------------------------------------------
// Auth, sessions, devices, API keys (§1.6 D7, §3.3, §3.4 Auth and devices)
// ---------------------------------------------------------------------------

export const CredentialKind = z.enum(['passphrase', 'passkey', 'recovery', 'api_key']);
export type CredentialKind = z.infer<typeof CredentialKind>;

export const ApiKeyScope = z.enum(['infer', 'mcp', 'shortcuts', 'api', 'admin']);
export type ApiKeyScope = z.infer<typeof ApiKeyScope>;

/**
 * A new passphrase. The server hashes at most 1024 UTF-8 bytes, which non-ASCII text reaches well
 * before 1024 characters, so the byte length is checked here too: a longer one is a validation
 * error instead of a failure after the request has taken effect (a recovery code already spent).
 */
export const Passphrase = z
  .string()
  .min(10)
  .max(1024)
  .refine((s) => new TextEncoder().encode(s).length <= 1024, { message: 'passphrase is longer than 1024 bytes' });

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

export const LoginRequest = z.object({
  passphrase: z.string().min(1).max(1024),
  device_name: z.string().max(100).optional(),
  /**
   * Non-browser clients (`ot login`) set this to get the session token in the body instead of
   * depending on the `Set-Cookie` header. The cookie is still set; browsers never ask for it.
   */
  return_token: z.boolean().optional(),
});
export type LoginRequest = z.infer<typeof LoginRequest>;

/**
 * `POST /auth/login`. `token` is present only when the request set `return_token`: it is the
 * session token, presented as the `ot_session` cookie (SESSION_COOKIE_NAME). The CLI uses it once
 * to mint an API key and then logs the session out.
 */
export const LoginResponse = z.object({ session: SessionInfo, token: z.string().optional() });
export type LoginResponse = z.infer<typeof LoginResponse>;
/** Name of the session cookie the server sets (and accepts a returned token in). */
export const SESSION_COOKIE_NAME = 'ot_session';

export const RecoveryRequest = z.object({
  code: z.string().min(1).max(128),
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
export const PassphraseChange = z.object({ current: z.string().min(1).max(1024), new: Passphrase });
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

/**
 * The "start a meeting" link convention (meeting prep's "Join to take notes" card action, §4.8):
 * the Home route with `meeting=start` plus the MeetingCreate fields as search params. The PWA's
 * Home reads it, asks for one click to start recording (capture needs a user gesture) and creates
 * the meeting with those fields (`POST /meetings`), so its notes are tied to the calendar event.
 */
export const MEETING_START_PATH = '/';
/** The search params of the link; Home drops them once the request is handled. */
export const MEETING_START_PARAMS = ['meeting', 'mode', 'title', 'calendar_event_id'] as const;
const MEETING_TITLE_MAX = 200;
const MEETING_EVENT_ID_MAX = 500;

/** The app-relative href that asks the PWA to start a meeting (a `navigate` CardAction). */
export function meetingStartHref(m: MeetingCreate): string {
  const q = new URLSearchParams({ meeting: 'start', mode: m.mode });
  if (m.title) q.set('title', m.title);
  if (m.calendar_event_id) q.set('calendar_event_id', m.calendar_event_id);
  return `${MEETING_START_PATH}?${q.toString()}`;
}

/**
 * The meeting a Home URL's search asks to start, or null when it asks for none. Lenient: an
 * unknown mode is `in_person`, the title is collapsed and capped, numbers are accepted as strings.
 */
export function parseMeetingStart(search: Record<string, unknown>): MeetingCreate | null {
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined;
  if (str(search.meeting) !== 'start') return null;
  const title = str(search.title)?.replace(/\s+/g, ' ').trim().slice(0, MEETING_TITLE_MAX);
  const eventId = str(search.calendar_event_id)?.trim().slice(0, MEETING_EVENT_ID_MAX);
  return {
    mode: str(search.mode) === 'online' ? 'online' : 'in_person',
    ...(title ? { title } : {}),
    ...(eventId ? { calendar_event_id: eventId } : {}),
  };
}

/** Query for `POST /meetings/:id/audio` (raw audio body, ordered by seq). */
export const MeetingAudioQuery = z.object({ seq: z.coerce.number().int().nonnegative() });
export const MeetingAudioAck = z.object({ seq: z.number().int(), partial: Transcript.optional() });
export type MeetingAudioAck = z.infer<typeof MeetingAudioAck>;

export const MeetingEndResponse = z.object({ meeting: Meeting, summary_run_id: Id.nullable() });
export type MeetingEndResponse = z.infer<typeof MeetingEndResponse>;

/** `GET /meetings` (newest first). */
export const MeetingsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  /** Started at or after (Unix ms). */
  since: z.coerce.number().int().optional(),
  /** Case-insensitive match on the title or summary. */
  q: z.string().optional(),
  /** Include meetings still recording (default true). */
  include_open: QueryBool.optional(),
});
export type MeetingsQuery = z.input<typeof MeetingsQuery>;

/** `GET /meetings/:id/transcript?from_ms=&to_ms=`: the stored segments of a span. */
export const MeetingTranscriptQuery = z.object({
  from_ms: z.coerce.number().int().nonnegative().optional(),
  to_ms: z.coerce.number().int().nonnegative().optional(),
});
export type MeetingTranscriptQuery = z.input<typeof MeetingTranscriptQuery>;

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
  /** A profile request returns 202 before the replacement engine has passed its health check. */
  switching_to: EngineProfile.optional(),
  profile_error: z.string().optional(),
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
  /**
   * The long-context mode of the core engine (§1.4 L4, one-off long jobs): whether it can run and
   * whether core runs in it right now. Absent from older cores and where no long-job runner is
   * wired.
   */
  long_context: LongContextState.optional(),
});
export type SystemStatus = z.infer<typeof SystemStatus>;

/** Free-space level of the data disk: `low` warns, `critical` means Dream, backups and pulls fail. */
export const StorageLevel = z.enum(['ok', 'low', 'critical']);
export type StorageLevel = z.infer<typeof StorageLevel>;

/** `GET /system/storage`: the disk that holds the data directory (System page device health). */
export const StorageStatus = z.object({
  path: z.string(),
  total_bytes: z.number(),
  free_bytes: z.number(),
  used_bytes: z.number(),
  level: StorageLevel,
});
export type StorageStatus = z.infer<typeof StorageStatus>;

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

export const RemoteRequest = z.object({
  on: z.boolean(),
  login_server: z
    .string()
    .min(1)
    .max(2048)
    .refine(
      (s) => {
        if (/\s/.test(s)) return false;
        try {
          const u = new URL(s);
          return u.protocol === 'https:' || u.protocol === 'http:';
        } catch {
          return false;
        }
      },
      { message: 'login_server must be an http:// or https:// URL' },
    )
    .nullable()
    .optional(),
});
export type RemoteRequest = z.infer<typeof RemoteRequest>;

export const RemoteStatus = z.object({
  on: z.boolean(),
  tailscale: z.enum(['not_installed', 'needs_login', 'stopped', 'running']),
  url: z.string().nullable(),
  login_url: z.string().nullable(),
  lan_url: z.string().nullable(),
  /**
   * SHA-256 fingerprint of the LAN CA certificate (DER, lowercase hex), null without one. Shown in
   * Settings → Remote and by `ot remote status` (`ot status` on the box prints it from the CA file
   * without a login) so a new client can confirm the certificate it fetched from the
   * unauthenticated `GET /system/lan/ca.crt` (trust on first use, like an SSH host key).
   */
  lan_ca_sha256: z.string().nullable().optional(),
});
export type RemoteStatus = z.infer<typeof RemoteStatus>;

/**
 * `<data>/updates/last-result.json`, written by the installer's update flow (deploy/lib/update.sh)
 * when an update finished or rolled back; core reads it for Settings → System → Updates.
 */
export const UpdateLastResult = z.object({
  ok: z.boolean(),
  from: z.string(),
  to: z.string(),
  error: z.string().nullable(),
  /** Outcome of the post-update `ot dream doctor`; null when it did not run. */
  dream_doctor: z.enum(['passed', 'failed', 'skipped']).nullable(),
  finished_at: Timestamp,
});
export type UpdateLastResult = z.infer<typeof UpdateLastResult>;

export const UpdateInfo = z.object({
  current: z.string(),
  latest: z.string().nullable(),
  available: z.boolean(),
  downloaded: z.boolean(),
  notes: z.string().nullable(),
  checked_at: Timestamp.nullable(),
  enabled: z.boolean(),
  /** The last update attempt (UpdateLastResult), null when none was recorded. */
  last_result: UpdateLastResult.nullable().optional(),
  /**
   * Background download state. Optional so older cores (which never send them) still parse:
   * a release download is running (daily check, "Download" or "Download and install") ...
   */
  downloading: z.boolean().optional(),
  /** ... for this version. */
  downloading_version: z.string().nullable().optional(),
  /** The last download failure since core started (cleared by the next successful one). */
  download_error: z.string().nullable().optional(),
  /** Core downloads releases itself here (an installed box under systemd). */
  can_download: z.boolean().optional(),
  /** "Download and install": the update starts as soon as the download is verified and staged. */
  apply_after_download: z.boolean().optional(),
});
export type UpdateInfo = z.infer<typeof UpdateInfo>;

export const BackupResult = z.object({ path: z.string(), bytes: z.number().int(), created_at: Timestamp });
export type BackupResult = z.infer<typeof BackupResult>;

/** A backup in `<data>/backups/` (`GET /system/backups`, `ot restore --list`). */
export const BackupFile = z.object({
  /** File name inside backups/ (what `POST /system/restore` takes). */
  name: z.string(),
  bytes: z.number().int().nonnegative(),
  created_at: Timestamp,
  /** Name of the matching `.extras.tar.zst` (adapters and vault), if any. */
  extras: z.string().nullable(),
});
export type BackupFile = z.infer<typeof BackupFile>;

/**
 * `POST /system/restore` (§6.4): put a backup back. Core cannot replace its own open database, so
 * it stages the snapshot, answers 202 and restarts; the swap happens at the next start before
 * the database is opened (the current database is kept as `opentruffle.sqlite.pre-restore-<ts>`).
 */
export const RestoreRequest = z.object({
  /** A name from `GET /system/backups`, or `latest`. Never a path. */
  backup: z.string().min(1).max(255),
  /** Also restore adapters/ and vault/ from the matching extras archive. */
  extras: z.boolean().default(false),
  confirm: z.literal('RESTORE'),
});
export type RestoreRequest = z.input<typeof RestoreRequest>;
export const RestoreResult = z.object({
  backup: BackupFile,
  extras: z.boolean(),
  /**
   * Core restarts right after answering. To know the restore was applied, poll
   * `GET /system/backups` until `last_restore.staged_at` equals `staged_at` (connection errors in
   * between are the restart) and read its `ok`; `GET /auth/status` answering only says some core
   * is up, possibly still the old one.
   */
  restarting: z.boolean(),
  /** When this restore was staged; matches `RestoreOutcome.staged_at` once applied. Absent from older cores. */
  staged_at: Timestamp.optional(),
});
export type RestoreResult = z.infer<typeof RestoreResult>;

/**
 * `<data>/restore/last.json`: what the last start did with a staged restore (written by
 * `applyStagedRestore` whether it swapped the database in or kept the old one), served as
 * `GET /system/backups` `last_restore`.
 */
export const RestoreOutcome = z.object({
  /** The staged backup's name (null when the marker naming it was unreadable). */
  backup: z.string().nullable(),
  /** `RestoreResult.staged_at` of the restore this outcome belongs to (null: unknown). */
  staged_at: Timestamp.nullable(),
  /** True when the database was replaced. */
  ok: z.boolean(),
  error: z.string().nullable(),
  applied_at: Timestamp,
  /** Where the replaced database was kept (`db/opentruffle.sqlite.pre-restore-<ts>`). */
  previous_database: z.string().nullable(),
  /** With `extras`: whether adapters/ and vault/ were unpacked (null when not asked for). */
  extras_ok: z.boolean().nullable(),
});
export type RestoreOutcome = z.infer<typeof RestoreOutcome>;

// ---------------------------------------------------------------------------
// Vault-backed secrets Settings stores for other packages (`GET|PUT|DELETE /secrets[/:key]`)
// ---------------------------------------------------------------------------

/**
 * Every secret the Settings UI and `ot` may write. Each names one field of one vault record, where
 * its consumer reads it: frontier API keys (inference), web search keys (connectors/web), notify
 * channel credentials (notify) and the Home Assistant URL and token (ambient).
 */
export const SecretKey = z.enum([
  'frontier.anthropic.api_key',
  'frontier.openai.api_key',
  'brave_api_key',
  'exa_api_key',
  'notify.telegram.bot_token',
  'notify.ntfy.token',
  'notify.ntfy.username',
  'notify.ntfy.password',
  'ambient.homeassistant.url',
  'ambient.homeassistant.token',
]);
export type SecretKey = z.infer<typeof SecretKey>;
/** Whether a secret holds a value; values are never returned. */
export const SecretStatus = z.object({ key: SecretKey, set: z.boolean() });
export type SecretStatus = z.infer<typeof SecretStatus>;
export const SecretValue = z.object({ value: z.string().min(1).max(4096) });
export type SecretValue = z.infer<typeof SecretValue>;

// ---------------------------------------------------------------------------
// Files written by `ot doctor` (§6.1 step 12) and read by the installer and core
// ---------------------------------------------------------------------------

/** `<data>/engines/benchmark.json`: engine speed baseline and the measured KV/compute footprint. */
export const BenchmarkFile = z.object({
  version: z.literal(1),
  measured_at: Timestamp,
  profile: EngineProfile,
  engine_unit: z.string(),
  engine_url: z.string(),
  model: z.string().nullable(),
  prefill_tok_s: z.number().nullable(),
  decode_tok_s: z.number().nullable(),
  ttft_ms: z.number().nullable(),
  prompt_tokens: z.number().int().nullable(),
  completion_tokens: z.number().int().nullable(),
  speed_method: z.enum(['engine', 'wall_clock']).nullable(),
  /** KV cache + compute buffers of the core engine; null when not measurable (Gufo profiles). */
  kv_compute_bytes: z.number().int().nonnegative().nullable(),
  kv_compute_method: z.enum(['engine_log', 'gtt_estimate']).nullable(),
  kv_budget_bytes: z.number().int().nonnegative(),
  ctx_total: z.number().int().nonnegative(),
});
export type BenchmarkFile = z.infer<typeof BenchmarkFile>;

export const HostCheckStatus = z.enum(['pass', 'warn', 'fail', 'skip']);
export type HostCheckStatus = z.infer<typeof HostCheckStatus>;
export const HostDoctorCheck = z.object({
  name: z.string(),
  status: HostCheckStatus,
  detail: z.string(),
  data: z.unknown().optional(),
});
export type HostDoctorCheck = z.infer<typeof HostDoctorCheck>;

/** `<data>/doctor.json`: every `ot doctor` check (the Dream trainer's report is DreamDoctorReport). */
export const HostDoctorReport = z.object({
  version: z.literal(1),
  ok: z.boolean(),
  generated_at: Timestamp,
  host: z.string(),
  profile: EngineProfile.nullable(),
  data_dir: z.string().nullable(),
  checks: z.array(HostDoctorCheck),
  benchmark: BenchmarkFile.nullable(),
  files: z.object({ doctor: z.string().nullable(), benchmark: z.string().nullable() }),
});
export type HostDoctorReport = z.infer<typeof HostDoctorReport>;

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
  serverTask: 'agent.server_task',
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

// ---------------------------------------------------------------------------
// Browser profiles and site grants (Settings → Browser, §4.10 A5; owner: browser)
// ---------------------------------------------------------------------------

/** Browser profile names (`GET /browser/vnc?profile=`, `/browser/profiles/:profile`). */
export const BROWSER_PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A site a profile may be driven on: a host name, covering its subdomains. */
export const SiteGrant = z.object({ site: z.string(), granted_at: Timestamp });
export type SiteGrant = z.infer<typeof SiteGrant>;

export const ProfileAccess = z.object({
  profile: z.string(),
  /** The user opened a sign-in for this profile, so its cookies may be signed in somewhere. */
  signed_in: z.boolean(),
  signed_in_at: Timestamp.nullable(),
  sites: z.array(SiteGrant),
});
export type ProfileAccess = z.infer<typeof ProfileAccess>;

/** `GET /browser/profiles`. `access` is absent from older cores. */
export const BrowserProfiles = z.object({
  profiles: z.array(z.string()),
  access: z.array(ProfileAccess).default([]),
});
export type BrowserProfiles = z.infer<typeof BrowserProfiles>;

/** `PUT /browser/profiles/:profile/sites`: a host name (a URL is reduced to its host). */
export const SiteGrantRequest = z.object({ site: z.string().min(1).max(2048) });
export type SiteGrantRequest = z.infer<typeof SiteGrantRequest>;

export const ProfileAccessResponse = z.object({ access: ProfileAccess });
export type ProfileAccessResponse = z.infer<typeof ProfileAccessResponse>;
