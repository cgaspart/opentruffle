import { z } from 'zod';
import { ContextPriority } from './cards.js';
import { Id, JSONSchema, Timestamp } from './common.js';
import { GlobalPermission } from './config.js';
import { ScheduleSpec } from './schedules.js';

// ---------------------------------------------------------------------------
// Apps, connections, tools (§1.5, §3.3 apps/connections/tool_index, §4.9)
// ---------------------------------------------------------------------------

export const AppSource = z.enum(['builtin', 'container', 'remote_mcp', 'local']);
export type AppSource = z.infer<typeof AppSource>;

export const PermissionLevel = z.enum(['default', 'read_only', 'read_write', 'auto_review']);
export type PermissionLevel = z.infer<typeof PermissionLevel>;

export const ConnectionStatus = z.enum(['ok', 'needs_auth', 'error', 'disabled']);
export type ConnectionStatus = z.infer<typeof ConnectionStatus>;

export const StepScope = z.enum(['install', 'connection']);
export type StepScope = z.infer<typeof StepScope>;

// --- install steps (§1.5 A7, §4.9 manifest) -----------------------------------

const scope = { scope: StepScope.default('connection') };

export const OAuthProviderConfig = z.object({
  authorize_url: z.string().optional(),
  token_url: z.string().optional(),
  /** For remote MCP: discover via protected-resource metadata instead. */
  discover: z.boolean().optional(),
  scopes: z.array(z.string()).default([]),
  client_id: z.string().optional(),
  extra_params: z.record(z.string(), z.string()).optional(),
});
export type OAuthProviderConfig = z.infer<typeof OAuthProviderConfig>;

export const InstallStep = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('oauth'),
    id: z.string().default('oauth'),
    ...scope,
    provider: OAuthProviderConfig,
    pkce: z.boolean().default(true),
  }),
  z.object({
    type: z.literal('device_code'),
    id: z.string().default('device_code'),
    ...scope,
    provider: z.object({
      device_authorization_url: z.string(),
      token_url: z.string(),
      /** Public OAuth client ID; when omitted, the install flow prompts for one before starting Device Flow. */
      client_id: z.string().min(1).optional(),
      scopes: z.array(z.string()).default([]),
    }),
  }),
  z.object({
    type: z.literal('text'),
    id: z.string(),
    ...scope,
    label: z.string(),
    placeholder: z.string().optional(),
    help: z.string().optional(),
    /** Regular expression the answer must match. */
    validator: z.string().optional(),
    optional: z.boolean().optional(),
  }),
  z.object({ type: z.literal('secret'), id: z.string(), ...scope, label: z.string(), help: z.string().optional() }),
  z.object({
    type: z.literal('files'),
    id: z.string(),
    ...scope,
    label: z.string(),
    accept: z.array(z.string()).optional(),
    /** Destination under the app's /data volume. */
    dest: z.string(),
    multiple: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('browser_login'),
    id: z.string().default('browser_login'),
    ...scope,
    url: z.string(),
    profile: z.string(),
    done_url_regex: z.string().optional(),
  }),
  z.object({
    type: z.literal('bash'),
    id: z.string().default('bash'),
    scope: StepScope.default('install'),
    run: z.string(),
    timeout_s: z.number().int().optional(),
  }),
  z.object({ type: z.literal('welcome'), id: z.string().default('welcome'), ...scope, markdown: z.string() }),
]);
export type InstallStep = z.input<typeof InstallStep>;
export type InstallStepParsed = z.infer<typeof InstallStep>;
export type InstallStepType = InstallStepParsed['type'];

// --- manifest (opentruffle.app.yaml) ------------------------------------------

export const AppManifest = z.object({
  manifest_version: z.literal(1),
  bundle_id: z.string().regex(/^[a-z0-9]+(\.[a-z0-9-]+)+$/, 'reverse-DNS bundle id'),
  name: z.string().min(1),
  version: z.string().default('0.0.0'),
  description: z.string().default(''),
  icon: z.string().optional(),
  /** Phosphor icon name used when no icon file exists. */
  phosphor_icon: z.string().optional(),
  image: z.string().optional(),
  build: z.object({ containerfile: z.string(), context: z.string().optional() }).optional(),
  connections: z.enum(['single', 'multi']).default('single'),
  foreground: z
    .object({ mcp: z.object({ port: z.number().int().default(8080), path: z.string().default('/mcp') }) })
    .nullable()
    .optional(),
  background: z
    .object({ command: z.array(z.string()).min(1), default_schedule: ScheduleSpec })
    .nullable()
    .optional(),
  remote_mcp: z
    .object({ url: z.string(), auth: z.enum(['oauth', 'bearer', 'none']).default('oauth') })
    .nullable()
    .optional(),
  install_steps: z.array(InstallStep).default([]),
  permissions_default: PermissionLevel.default('read_only'),
  network: z.object({ egress: z.array(z.string()).default([]) }).optional(),
  /** SKILL.md folders bundled with the app (§1.5 A15). */
  skills: z.array(z.string()).optional(),
  categories: z.array(z.string()).optional(),
  homepage: z.string().optional(),
  /** Requires internet (disabled in air-gap). */
  requires_internet: z.boolean().default(true),
});
export type AppManifest = z.input<typeof AppManifest>;
export type AppManifestParsed = z.infer<typeof AppManifest>;

export const App = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  source: AppSource,
  manifest: AppManifest,
  image_digest: z.string().nullable(),
  enabled: z.boolean(),
  installed_at: Timestamp,
  updated_at: Timestamp,
  /** Derived for the PWA. */
  connection_count: z.number().int().optional(),
  /**
   * Derived: the catalog entry's `unofficial` flag when the app was installed from the catalog
   * (so the badge does not change on install), otherwise the manifest categories
   * (UNOFFICIAL_CATEGORY). Absent from older cores.
   */
  unofficial: z.boolean().optional(),
});
export type App = z.infer<typeof App>;

export const Connection = z.object({
  id: Id,
  app_id: z.string(),
  label: z.string(),
  account_hint: z.string().nullable(),
  permission: PermissionLevel,
  review_notes: z.string().nullable(),
  allow_proactive_writes: z.boolean(),
  vault_ref: z.string().nullable(),
  status: ConnectionStatus,
  consecutive_auth_failures: z.number().int().nonnegative(),
  created_at: Timestamp,
});
export type Connection = z.infer<typeof Connection>;

export const ConnectionUpdate = z.object({
  label: z.string().min(1).optional(),
  permission: PermissionLevel.optional(),
  review_notes: z.string().nullable().optional(),
  allow_proactive_writes: z.boolean().optional(),
});
export type ConnectionUpdate = z.infer<typeof ConnectionUpdate>;

/** MCP tool annotations plus our `payment` tag (§1.5 A10, §4.3). */
export const ToolAnnotations = z.object({
  title: z.string().optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
  payment: z.boolean().optional(),
});
export type ToolAnnotations = z.infer<typeof ToolAnnotations>;

export const ToolIndexEntry = z.object({
  /** `<app>.<connection-label>.<tool>`, e.g. `gmail.work.search`. */
  qualified_name: z.string(),
  app_id: z.string(),
  connection_id: Id.nullable(),
  name: z.string(),
  description: z.string(),
  input_schema: JSONSchema,
  annotations: ToolAnnotations,
  icon: z.string().nullable(),
  updated_at: Timestamp,
});
export type ToolIndexEntry = z.infer<typeof ToolIndexEntry>;

export const UserTool = z.object({
  id: Id,
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  description: z.string(),
  input_schema: JSONSchema,
  path: z.string(),
  version: z.number().int().positive(),
  created_by_node_id: z.number().int().nullable(),
  enabled: z.boolean(),
  created_at: Timestamp,
});
export type UserTool = z.infer<typeof UserTool>;

export const Skill = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  path: z.string(),
  app_id: z.string().nullable(),
});
export type Skill = z.infer<typeof Skill>;

// --- self-authored tools and skills (Settings → Tools; owner: sandbox, §4.10) -----

/** `GET /sandbox/tools/:name`: the tool and its code. */
export const UserToolDetail = z.object({ tool: UserTool, code: z.string() });
export type UserToolDetail = z.infer<typeof UserToolDetail>;

/** `PATCH /sandbox/tools/:name`. */
export const UserToolPatch = z.object({ enabled: z.boolean() });
export type UserToolPatch = z.infer<typeof UserToolPatch>;

/** Where a skill comes from: an installed app, the data directory, or bundled site skills. */
export const SkillSource = z.enum(['installed', 'data', 'bundled']);
export type SkillSource = z.infer<typeof SkillSource>;

/** `GET /sandbox/skills` entries. Bundled skills are the browser site skills (unofficial by nature). */
export const SkillInfo = z.object({
  name: z.string(),
  description: z.string(),
  source: SkillSource,
  app_id: z.string().nullable().optional(),
});
export type SkillInfo = z.infer<typeof SkillInfo>;

/** `GET /tools/icons` (A10): Phosphor icon name per tool name (built-in and qualified app tools). */
export const ToolIcons = z.object({ icons: z.record(z.string(), z.string()) });
export type ToolIcons = z.infer<typeof ToolIcons>;

// --- catalog (App Store, §4.9) -----------------------------------------------

/**
 * "Unofficial" integrations: not made or endorsed by the service they connect to (a third-party
 * app, or a site skill that drives the service's website because there is no public API). A
 * manifest or catalog index marks one with this category; apps derives `CatalogEntry.unofficial`
 * from it (unless the signed index sets the flag) and `App.unofficial` keeps the catalog's value
 * for apps installed from it.
 */
export const UNOFFICIAL_CATEGORY = 'unofficial';

/** Whether a category list marks an integration unofficial (case-insensitive). */
export function hasUnofficialCategory(categories: readonly string[] | null | undefined): boolean {
  return (categories ?? []).some((c) => c.trim().toLowerCase() === UNOFFICIAL_CATEGORY);
}

export const CatalogEntry = z.object({
  bundle_id: z.string(),
  name: z.string(),
  description: z.string(),
  version: z.string(),
  icon_url: z.string().optional(),
  manifest_url: z.string(),
  image: z.string().optional(),
  digest: z.string().optional(),
  categories: z.array(z.string()).default([]),
  builtin: z.boolean().default(false),
  installed: z.boolean().optional(),
  /**
   * Not made or endorsed by the service it connects to. The signed index may set it; otherwise
   * apps derives it from `categories` (UNOFFICIAL_CATEGORY). Absent from older cores.
   */
  unofficial: z.boolean().optional(),
});
export type CatalogEntry = z.infer<typeof CatalogEntry>;

export const CatalogIndex = z.object({ version: z.literal(1), generated_at: z.string(), apps: z.array(CatalogEntry) });
export type CatalogIndex = z.infer<typeof CatalogIndex>;

// --- install sessions (§3.4 Apps) ---------------------------------------------

export const InstallRequest = z.object({
  /**
   * Catalog bundle id, git URL, OCI reference, remote MCP URL, local path (on the box), or the
   * `upload:<sha256>` source returned by `POST /apps/bundles`.
   */
  source: z.string().min(1),
  kind: z.enum(['catalog', 'git', 'oci', 'remote_mcp', 'local', 'upload']).optional(),
  /** Add a connection to an already-installed app instead of installing. */
  app_id: z.string().optional(),
  label: z.string().optional(),
});
export type InstallRequest = z.infer<typeof InstallRequest>;

/**
 * `POST /apps/bundles` (`ot apps deploy` from another machine): the body is a tar archive
 * (optionally gzip-compressed) of an app directory with `opentruffle.app.yaml` at its root.
 * Core unpacks it (regular files and directories only, nothing outside the root) into its own
 * storage and returns a source to pass to `POST /apps/install` with kind `upload`. Uploaded code
 * is treated like a git checkout: it must build or ship a container outside dev mode.
 */
export const AppBundleUploaded = z.object({
  source: z.string().regex(/^upload:[0-9a-f]{64}$/),
  kind: z.literal('upload'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  bundle_id: z.string(),
  version: z.string(),
});
export type AppBundleUploaded = z.infer<typeof AppBundleUploaded>;
/** Upload limits for `POST /apps/bundles` (archive bytes, unpacked bytes, entries). */
export const APP_BUNDLE_MAX_BYTES = 64 * 1024 * 1024;
export const APP_BUNDLE_MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
export const APP_BUNDLE_MAX_FILES = 5000;

/** What the PWA must render for the current step. */
export const InstallPrompt = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('form'),
    fields: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        secret: z.boolean(),
        placeholder: z.string().optional(),
        help: z.string().optional(),
        optional: z.boolean().optional(),
      }),
    ),
  }),
  z.object({ type: z.literal('oauth'), authorize_url: z.string() }),
  z.object({
    type: z.literal('device_code'),
    verification_uri: z.string(),
    user_code: z.string(),
    expires_at: Timestamp,
  }),
  z.object({ type: z.literal('browser_login'), vnc_url: z.string(), profile: z.string() }),
  z.object({ type: z.literal('files'), id: z.string(), label: z.string(), accept: z.array(z.string()).optional() }),
  z.object({ type: z.literal('progress'), message: z.string(), log: z.array(z.string()).optional() }),
  z.object({ type: z.literal('welcome'), markdown: z.string() }),
]);
export type InstallPrompt = z.infer<typeof InstallPrompt>;

export const InstallSession = z.object({
  id: Id,
  app_id: z.string(),
  connection_id: Id.nullable(),
  status: z.enum(['awaiting_user', 'running', 'done', 'error', 'cancelled']),
  step_index: z.number().int().nonnegative(),
  step_count: z.number().int().nonnegative(),
  step_type: z.string().nullable(),
  prompt: InstallPrompt.nullable(),
  error: z.string().nullable(),
  manifest: AppManifest.optional(),
});
export type InstallSession = z.infer<typeof InstallSession>;

export const InstallStepAnswer = z.object({
  /** Field values by step field id (text/secret), or `{code,state}` after OAuth, or `{done:true}`. */
  answers: z.record(z.string(), z.unknown()).default({}),
});
export type InstallStepAnswer = z.input<typeof InstallStepAnswer>;

export const ConnectionCreate = z.object({ label: z.string().min(1).optional() });
export type ConnectionCreate = z.infer<typeof ConnectionCreate>;

// --- background cycle JSONL (§4.9 runtime) ------------------------------------

export const CycleLine = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('context'),
    content: z.string(),
    uris: z.array(z.string()).default([]),
    priority: ContextPriority.default('normal'),
    external_id: z.string().optional(),
    occurred_at: Timestamp.optional(),
  }),
  z.object({ type: z.literal('auth_failure'), detail: z.string().optional() }),
  z.object({
    type: z.literal('log'),
    level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    msg: z.string(),
  }),
]);
export type CycleLine = z.infer<typeof CycleLine>;

export const CycleResult = z.object({
  items: z.number().int().nonnegative(),
  auth_failure: z.boolean().default(false),
  error: z.string().optional(),
  /** Opaque resume cursor persisted per connection (e.g. Gmail historyId). */
  cursor: z.string().optional(),
});
export type CycleResult = z.input<typeof CycleResult>;

/** `POST /apps/context` (app token) body — the `submit_text` equivalent (A2). */
export const AppContextSubmit = z.object({
  content: z.string().min(1),
  uris: z.array(z.string()).default([]),
  priority: ContextPriority.default('normal'),
  external_id: z.string().optional(),
  occurred_at: Timestamp.optional(),
});
export type AppContextSubmit = z.input<typeof AppContextSubmit>;

// --- permissions ---------------------------------------------------------------

export const GlobalPermissionSetting = z.object({
  permission: GlobalPermission,
  auto_pay_under_usd: z.number().nonnegative().nullable().default(null),
});
export type GlobalPermissionSetting = z.input<typeof GlobalPermissionSetting>;

// --- OAuth / vault --------------------------------------------------------------

export const OAuthTokens = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  token_type: z.string().default('Bearer'),
  expires_at: Timestamp.optional(),
  scope: z.string().optional(),
  issuer: z.string().optional(),
});
export type OAuthTokens = z.infer<typeof OAuthTokens>;

/** A connection's secret bag stored in the vault under `connections.vault_ref`. */
export const ConnectionSecrets = z.object({
  oauth: OAuthTokens.optional(),
  client: z
    .object({ client_id: z.string(), client_secret: z.string().optional(), registration: z.unknown().optional() })
    .optional(),
  values: z.record(z.string(), z.string()).default({}),
});
export type ConnectionSecrets = z.input<typeof ConnectionSecrets>;

export const OAuthCallbackQuery = z.object({
  code: z.string().optional(),
  state: z.string(),
  iss: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});
export type OAuthCallbackQuery = z.infer<typeof OAuthCallbackQuery>;

// ---------------------------------------------------------------------------
// Calendar feed between calendar apps and proactive (§4.8 briefing, meeting prep, H7)
// ---------------------------------------------------------------------------

/**
 * Calendar apps (the CalDAV and Google Calendar connectors, or any app) expose their events to
 * proactive through a read-only tool with this bare name. Proactive calls every indexed
 * `<app>.<connection>.list_events` (AgentApi.callTool, trigger `proactive`) and reads the tool
 * result's `data` as CalendarListEventsResult.
 */
export const CALENDAR_LIST_EVENTS_TOOL = 'list_events';

export const CalendarResponseStatus = z.enum(['accepted', 'declined', 'tentative', 'needs_action', 'delegated']);
export type CalendarResponseStatus = z.infer<typeof CalendarResponseStatus>;

export const CalendarAttendee = z.object({
  name: z.string().optional(),
  email: z.string(),
  status: CalendarResponseStatus.optional(),
  self: z.boolean().optional(),
  optional: z.boolean().optional(),
});
export type CalendarAttendee = z.infer<typeof CalendarAttendee>;

/** One event occurrence as `list_events` returns it. */
export const CalendarEventRecord = z.object({
  /** The provider's id (Google event id, CalDAV object URL); with `instance`, one occurrence. */
  id: z.string(),
  uid: z.string().optional(),
  /** Recurrence instance (ISO) for occurrences of a recurring series. */
  instance: z.string().optional(),
  calendar_id: z.string(),
  calendar: z.string(),
  title: z.string(),
  /** ISO date-time with offset, or `YYYY-MM-DD` for all-day events (local to `time_zone`). */
  start: z.string(),
  /** Exclusive end, same format as `start`. */
  end: z.string(),
  all_day: z.boolean(),
  time_zone: z.string(),
  status: z.enum(['confirmed', 'tentative', 'cancelled']),
  location: z.string().optional(),
  /** Meeting link (Meet, Zoom, Teams ...). */
  conference_url: z.string().optional(),
  organizer: z.object({ name: z.string().optional(), email: z.string().optional() }).optional(),
  attendees: z.array(CalendarAttendee),
  /** The user's own response when they are an attendee. */
  your_response: CalendarResponseStatus.optional(),
  recurring: z.boolean(),
  /** The event in the provider's UI. */
  url: z.string().optional(),
});
export type CalendarEventRecord = z.infer<typeof CalendarEventRecord>;

export const CalendarListEventsArgs = z.object({
  /** Window start (ISO date-time or date; default now). */
  start: z.string().optional(),
  /** Window end (default start + 7 days). */
  end: z.string().optional(),
  query: z.string().optional(),
  max_results: z.number().int().min(1).max(250).optional(),
});
export type CalendarListEventsArgs = z.infer<typeof CalendarListEventsArgs>;

/** `data` of a `list_events` result: events ascending by start, cancelled ones left out. */
export const CalendarListEventsResult = z.object({
  /** Zone the times are shown in (the user's or the calendar's). */
  time_zone: z.string(),
  events: z.array(CalendarEventRecord),
});
export type CalendarListEventsResult = z.infer<typeof CalendarListEventsResult>;

// --- feeds tool contract (H11 morning briefing) --------------------------------

/**
 * The feeds tool contract (H11 "web search, RSS and calendar"). A feeds app (the built-in "RSS &
 * Atom feeds" app, `dev.opentruffle.feeds`, one connection per set of subscriptions) exposes a
 * read-only `feeds_recent` tool; proactive's morning briefing calls
 * `<app>.<connection>.feeds_recent` (AgentApi.callTool, trigger `proactive`) and reads the tool
 * result's `data` as FeedsRecentResult. Subscriptions are connections of that app, not a setting.
 */
export const FEEDS_RECENT_TOOL = 'feeds_recent';
/** The subscriptions of one connection. */
export const FEEDS_LIST_TOOL = 'feeds_list';

export const FeedsRecentArgs = z.object({
  /** How far back (hours, default 24, at most two weeks). */
  hours: z.number().int().min(1).max(336).default(24),
  max_per_feed: z.number().int().min(1).max(50).default(10),
  /** Only feeds whose URL contains this. */
  feed: z.string().min(1).optional(),
});
export type FeedsRecentArgs = z.input<typeof FeedsRecentArgs>;

/** One entry as `feeds_recent` returns it. */
export const FeedItemRecord = z.object({
  feed_url: z.string(),
  feed_title: z.string(),
  id: z.string(),
  title: z.string(),
  url: z.string().optional(),
  summary: z.string().optional(),
  /** Unix ms. */
  published: z.number().optional(),
  author: z.string().optional(),
});
export type FeedItemRecord = z.infer<typeof FeedItemRecord>;

export const FeedStatus = z.object({
  url: z.string(),
  title: z.string().optional(),
  ok: z.boolean(),
  error: z.string().optional(),
  /** Entries returned from this feed. */
  items: z.number().int(),
});
export type FeedStatus = z.infer<typeof FeedStatus>;

/** `data` of a `feeds_recent` result. */
export const FeedsRecentResult = z.object({
  since: Timestamp,
  feeds: z.array(FeedStatus),
  /** Newest first. */
  items: z.array(FeedItemRecord),
});
export type FeedsRecentResult = z.infer<typeof FeedsRecentResult>;

// --- redeploying an installed app (§1.6 D9) ------------------------------------

/** `POST /apps/update`: new code and manifest for an app that keeps its connections and data. */
export const AppUpdateRequest = z.object({
  /** The new version: same forms as an install source. Default: where the app was installed from. */
  source: z.string().min(1).optional(),
  kind: InstallRequest.shape.kind,
  /** The installed app this must update (required without `source`; checked against the new manifest). */
  app_id: z.string().min(1).optional(),
  /** Resolve the source and report the changes without building or changing anything. */
  dry_run: z.boolean().optional(),
});
export type AppUpdateRequest = z.infer<typeof AppUpdateRequest>;

export const ManifestChange = z.object({ field: z.string(), from: z.unknown(), to: z.unknown() });
export type ManifestChange = z.infer<typeof ManifestChange>;

export const AppUpdateResult = z.object({
  app_id: z.string(),
  dry_run: z.boolean(),
  applied: z.boolean(),
  from_version: z.string(),
  to_version: z.string(),
  /** The source the new version came from (an upload is reported as `upload:<sha256>`). */
  source: z.string(),
  changes: z.array(ManifestChange),
  /** Why the update cannot be applied in place (empty when it can). */
  blockers: z.array(z.string()),
  connections: z.number().int(),
  /** Tools indexed after the update (absent on a dry run). */
  tools: z.number().int().optional(),
  app: App.optional(),
});
export type AppUpdateResult = z.infer<typeof AppUpdateResult>;

/** `GET /apps/:id/update`: whether the app can be redeployed, and from where by default. */
export const AppUpdateInfo = z.object({
  app_id: z.string(),
  updatable: z.boolean(),
  /** Why it cannot be redeployed in place, when it cannot. */
  reason: z.string().nullable(),
  /** The source a redeploy uses by default (null: give one). */
  source: z.string().nullable(),
  kind: InstallRequest.shape.kind.nullable(),
  runner: z.string().nullable(),
});
export type AppUpdateInfo = z.infer<typeof AppUpdateInfo>;

// --- data per source (O10 "Delete data from this connection") ------------------

/**
 * One source of context items: an app connection, or an app's items without one, with what it
 * contributed. `removed` sources are what is left of an app or connection removed without
 * deleting its data (`GET /apps/data`; `DELETE /connections/:id/data`, `DELETE /apps/:id/data`).
 */
export const DataSource = z.object({
  app_id: z.string(),
  /** Null when the app is no longer installed. */
  app_name: z.string().nullable(),
  connection_id: z.string().nullable(),
  /** The connection's label; null when removed or for app-level items. */
  label: z.string().nullable(),
  items: z.number().int(),
  first_at: z.number().nullable(),
  last_at: z.number().nullable(),
  status: z.enum(['connected', 'removed']),
});
export type DataSource = z.infer<typeof DataSource>;

export const DataSources = z.object({ sources: z.array(DataSource) });
export type DataSources = z.infer<typeof DataSources>;

/** `DELETE /connections/:id/data`, `DELETE /apps/:id/data`: how many context items were deleted. */
export const PurgeResult = z.object({ ok: z.literal(true), deleted: z.number().int() });
export type PurgeResult = z.infer<typeof PurgeResult>;
