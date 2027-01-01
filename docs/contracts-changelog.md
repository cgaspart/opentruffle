# Contracts changelog

`@opentruffle/shared` (`packages/shared`) holds the contracts every package and client is written
against: routes, events, schemas, module ports and file formats. This file records two rounds of
changes made to it before the first public release, when definitions that packages had kept
privately (local route lists, casts, untyped fetches) were moved into the contract. It is a
reference for contributors who touch `packages/shared`; to learn how the system works, read
[architecture.md](architecture.md) instead.

Every change is backward compatible: new routes, new optional fields, new exports, or schemas
that accept everything the old ones did. Each entry says what moved into the contract, which
producers and consumers switched to it, and, where a workaround stays, why it is right. An entry
marked "Resolved" names the contract that replaced a private definition. "Documented" marks a
workaround or a limit that was kept on purpose, with the reason. "Older cores" and "older clients"
mean builds from before the change; no release was published in between.

## Engine profile switches

`GET /system/status` includes the optional `switching_to` profile while a switch runs.
After a failure, `profile_error` gives the reason until the next switch or server restart.
Settings and `ot profile --wait` use these fields because the 202 response from
`PUT /system/profile` only acknowledges the request.

## Chat thinking depth

The `reasoning_effort` setting accepts `off`, `low` and `high` and defaults to `low` on existing
installs. A chat message can override that setting with an optional `reasoning` field. Omitting it
keeps the user's usual depth. An unrelated settings patch preserves the current value.

## First round

### Events

**EPHEMERAL_EVENTS and seq semantics** (`events.ts`). Resolved.
- The doc comment on `EPHEMERAL_EVENTS` is now the normative seq contract (five rules): persisted
  seqs are unique and strictly increasing; ephemeral events carry the latest persisted seq; SSE
  frames always carry `id: <seq>`; clients drop only `seq < cursor`.
- `EPHEMERAL_EVENTS` adds `ambient.state` and `meeting.transcript`. `OPTIONALLY_EPHEMERAL_EVENTS`
  lists the types some producers emit with `{persist:false}` (`dream.progress`, `schedule.fired`,
  `map.updated`). `isPersistedEmit(type, opts)` is the one predicate for "is this stored".
- `BusEvent.ephemeral?: true` marks non-persisted events in process.
- The kernel bus uses `isPersistedEmit` and sets `ephemeral`; the web SSE client comment follows rule 5.

**Meetings events** (`events.ts`). Resolved: `meeting.updated` (persisted, `{meeting}`) on create,
end, summary done/failed; `meeting.transcript` (ephemeral) with the decoded segments per chunk.
Speech emits both.

### Routes

| Route | Owner | Replaces |
|---|---|---|
| `GET /approvals`, `GET /approvals/:id` | agent | Web/CLI replaying `approval.*` events to rebuild an approval (web: `GET /approvals/:id`; CLI: `ot approvals list`, and `ot convo`/`wait` fill approvals the stream missed with `?run_id=`) |
| `GET /runs/:id` (+ `retry_of`, `retried_by`) | agent | CLI scanning thread nodes to find core's retry of a fence-lost run |
| `GET /system/backups` (+ `last_restore`), `POST /system/restore` (+ `staged_at`) | server | `ot restore` stopping core and swapping the DB as root |
| `POST /dreams/doctor` | dream | `ot dream doctor` composing the Dream module itself |
| `POST /apps/bundles` (+ install kind `upload`) | apps | `ot apps deploy` refusing a local dir when core is remote |
| `GET /secrets`, `PUT/DELETE /secrets/:key` | server | Settings → Privacy, Notifications and Ambient light telling the user to edit the vault by hand |
| `GET /system/exports/:token` | server | Export download path hard-coded in server and web |
| `GET /meetings`, `GET /meetings/:id`, `GET /meetings/:id/transcript` | speech | No read API for meetings |

Notes:
- **Restore**: core stages `<data>/restore/staged.sqlite` + `pending.json`, answers 202 and
  restarts (SIGTERM under systemd, `restarting: true`); `applyStagedRestore` swaps it in at
  start, before the database opens. Only one restore stages at a time (the in-flight flag is set
  before the first await; a second request gets 409 `restore_in_progress`), each staging fills a
  uniquely named partial file, and the copy must pass `PRAGMA quick_check` before it is staged.
  Every staged restore's outcome, applied or refused, goes to `<data>/restore/last.json`
  (`RestoreOutcome`), served as `GET /system/backups` `last_restore`; `RestoreResult.staged_at`
  identifies it. `ot restore` reports success only once the restarted core's `last_restore`
  matches that `staged_at` and says `ok`; against an older core it first waits for the old
  process to go away. The CLI goes through core when it is reachable and logged in, and keeps
  the local path for `--local`, `--no-start`, a file path, or core down.
  Documented limit: without systemd (dev) core cannot restart itself; `restarting` is false and the
  restore applies at the next manual start.
- **Dream doctor**: answers `skipped: true` on turbo/max, 409 while a dream or another doctor
  runs. The CLI keeps its local path, because the installer runs the smoke test before anyone has
  logged in.
- **App bundles**: gzip or plain ustar (pax and GNU long names accepted); links, devices and
  paths outside the root are refused; limits in `APP_BUNDLE_MAX_*`. Uploaded code is handled
  like a git checkout (needs a container outside dev mode). `ot apps deploy` packs and uploads
  when core is not local, or with `--upload`.
- **Credential routes**: `CREDENTIAL_ROUTE_KEYS` (shared) now lists them; the server middleware
  compiles them instead of keeping its own list.

### Auth and remote access

**Login returning a token.** Resolved: `LoginRequest.return_token?`; `LoginResponse.token?`
is set only when asked. `SESSION_COOKIE_NAME` is shared. The CLI sends `return_token` and no
longer depends on `Set-Cookie`; older cores still work through the cookie.

**LAN CA bootstrap.** Resolved: `RemoteStatus.lan_ca_sha256` (SHA-256 of the CA's DER, hex) is
shown in Settings → Remote access and by `ot remote status`; `ot status` run on the box prints it from
`/etc/opentruffle/tls/ca.crt` without a login, so a person whose first client is the CLI has an
out-of-band value. `GET /system/lan/ca.crt` also sends `x-ot-ca-sha256`.
`ot login --ca-fingerprint <sha256>` / `--fetch-ca` fetch the CA over an unverified connection
(only that request) and pin it only when the fingerprint matches or the person confirms it. The
response must be exactly one PEM certificate with `CA:TRUE`; a bundle (the box's CA followed by
another), extra PEM blocks or other data are refused, and only the certificate that was
fingerprinted, re-encoded from its DER, is saved as `ca_file`.

### Settings

**Partial settings schema.** Resolved: `SettingsPatch` (keys optional, top-level defaults
removed so a missing key stays missing) is the `PUT /settings` body.

**Notify and ambient credentials.** Resolved: the `SecretKey`s `notify.telegram.bot_token`,
`notify.ntfy.{token,username,password}` and `ambient.homeassistant.{url,token}` now have writers:
Settings → Notifications (Telegram bot token; ntfy token, or user name and password) and
Settings → Ambient light (Home Assistant address and token, shown with the Home Assistant provider)
use the same set/replace/remove field as Settings → Privacy (`PUT`/`DELETE /secrets/:key`, values
never read back). The notify (`TELEGRAM_VAULT_REF`, `NTFY_VAULT_REF`) and ambient
(`HA_VAULT_REF`) docs point at those keys; the connector-connection fallbacks stay.

### Memory

**Point-in-time listing.** Resolved: `GET /memory/items?as_of=<ms>` lists only the versions
valid at that instant (the bi-temporal test retrieval uses: not retracted, started by then, not
yet ended; retracted rows never), and the response echoes `as_of`. Settings → Memory "True on
<date>" asks for it and pages normally; when the echo is missing (an older core ignored the
parameter) it falls back to pulling every version (up to 40 pages) and working the snapshot out
itself.

### Map

**Recency on the compact map.** Resolved: `MapResponse.occurred_at` is an optional array,
index-aligned with `items`, holding each point's `occurred_at` (null when it has none). A
parallel array rather than a sixth tuple element, because older clients parse the five-element
`MapPoint` tuple strictly. `packages/map` fills it (and bumps the ETag prefix so bodies cached
from an older core are refetched); the web Map sizes every point from it, in both views, and
keeps the Now-view plus `GET /map/items` lookups only for cores that do not send it.

### Module ports (`interfaces.ts`)

- **Supervisor `applyProfile` / `profile`.** Resolved: `ProfileSupervisor extends Supervisor`;
  server and dream use it instead of casting.
- **Memory-write port.** Resolved: `MemoryWritePort` (`writeMemory`, `setProfile`,
  `setCustomInstructions`) on `MemoryModule.writes`. The memory HTTP handlers and devworld seeding
  share the same validation and trust handling.
- **Attachment-create API.** Resolved: `AttachmentWriter` (`put`, `putFile`, `get`) on
  `AgentModule.attachments`, passed into apps (connection ctx), browser (screenshots), speech
  (meeting recordings) and connectors (email attachments). `ATTACHMENT_FORM_FIELD` names the
  multipart field. Documented: `POST /attachments` still accepts any field name, because older
  clients send other names.
- **`getThread`.** Resolved: `AgentApi.getThread(id)`; proactive uses it instead of reading the
  threads table.
- **Per-call tool classification.** Resolved: `Tool.classify?(args)` returns the annotations of
  one call; the agent applies them when resolving a built-in call and the permission gate
  (`evaluateGate`) uses them in place of the static annotations (a classifier that throws falls
  back to the static ones). The browser tools classify: link, tab, option and other control
  clicks, plain fills and selects are non-destructive writes (allowed under the default
  `read_only`), submits and button clicks are destructive, purchase-named buttons are payments.
  The static `destructiveHint: true` stays as the conservative reading for consumers without
  the hook.
- **`remote_mcp` re-discovery.** Resolved: `BuiltinApp.discover?(conn)`. The MCP proxy, Notion,
  GitHub and Home Assistant implement it. Apps re-discovers built-ins at startup
  (`toolIndexRefresh`). A `remote_mcp` built-in without the hook goes through the pool.

### Nodes and approvals

**Approval node role.** Resolved: `NODE_ROLE_BY_KIND` fixes `action` and `approval` nodes to
role `event`. `ApprovalNodeData` gains optional `state`, `tool`, `tool_call_id`, `note` and
`trigger`; the agent mirrors decisions onto the node. Web reads `node.data.state` and fetches
`GET /approvals/:id`. Documented: web falls back to event replay against older cores.

### Calendar and email

- **Calendar events API.** Resolved: `CALENDAR_LIST_EVENTS_TOOL`, `CalendarListEventsArgs`,
  `CalendarEventRecord`, `CalendarListEventsResult`. CalDAV produces them; proactive consumes
  them. Documented: proactive keeps the context-item fallback for calendar apps that do not
  expose the tool.
- **Email attachment download.** Resolved: Gmail and IMAP expose a `download_attachment` tool
  that stores the file through `AttachmentWriter` (cap `MAX_EMAIL_ATTACHMENT_BYTES`) and returns
  the attachment metadata. Documented: `ImapSession.download` is optional, because test and
  fake sessions do not implement it; the tool then reports it unsupported.

### File formats

**Benchmark and doctor JSON schemas.** Resolved:
- `BenchmarkFile`, `HostDoctorReport` and `HostDoctorCheck` describe the files `ot doctor` writes.
  The CLI types are now aliases, and `benchmark.json` is validated before it is written.
- `DreamDoctorReport`/`DreamDoctorCheck` describe the trainer's report. Dream extends it with a
  required `ok`. `schemas/trainer-doctor.schema.json` is generated for the Python trainer.
- `UpdateLastResult` describes `last-result.json`, which the updater writes and core reads.

### Kept as it was

- **Meeting audio/mp4**: fragmented MP4 chunks cannot be decoded one by one, so live
  transcription accepts webm/ogg/wav only.
- **App-token validator**: routes with `auth: 'app_token'` are still checked by the apps package,
  not by a shared validator. Only apps mints and checks these tokens, so a shared validator
  would just move apps' code into shared.

## Second round

The definitions that later features had kept beside the contract (package-local route lists,
`api.extra()` in the web and CLI clients, local schemas and casts) are now in
`@opentruffle/shared`. Producers and consumers use the shared definitions, and the workarounds
have been deleted: the files `packages/web/src/lib/extra-api.ts`, `packages/web/src/lib/extras.ts`
and `packages/cli/src/extras.ts`, `ApiClient.extra()` on both clients, the server's
`PUBLIC_EXTRAS` and `SYSTEM_EXTRA_ROUTES`, apps' `APP_UPDATE_ROUTES` and `APPS_EXTRA_ROUTES`,
map's `MOODBOARD_ROUTES` and the web's `expectThread` cast.

### Routes

`RouteDef.owner` adds `sandbox` and `browser`.

| Route | Owner | Replaces |
|---|---|---|
| `GET/POST /long-jobs`, `GET /long-jobs/:id`, `POST /long-jobs/:id/cancel` | agent | Agent-local schemas and `web/lib/long-jobs.ts` `longJobsApi` |
| `GET /tools/icons` | agent | `api.extra` in ToolIcon |
| `GET /sandbox/tools`, `GET/PATCH/DELETE /sandbox/tools/:name`, `GET /sandbox/skills` | sandbox | Sandbox-local zod bodies, `api.extra` in Settings → Tools |
| `GET /browser/profiles`, `DELETE /browser/profiles/:profile`, `PUT/DELETE /browser/profiles/:profile/sites[/:site]` | browser | Browser-local types, `api.extra` in Settings → Browser |
| `POST /apps/update`, `GET /apps/:id/update` | apps | `APP_UPDATE_ROUTES`, the raw fetches behind `ot apps deploy --update` and the web's `update-app.ts` |
| `POST /system/updates/check`, `POST /system/updates/download`, `GET /system/storage` | server | `SYSTEM_EXTRA_ROUTES`, CLI/web `extras` |
| `GET /apps/data`, `DELETE /apps/:id/data`, `DELETE /connections/:id/data` | apps | `APPS_EXTRA_ROUTES`, CLI/web `extras` |
| `POST/GET /map/moodboards`, `GET/DELETE /map/moodboards/:id` | map | `MOODBOARD_ROUTES`, web `moodboardCall` |
| `GET /oauth/client-metadata.json` (auth `none`) | apps | Server `PUBLIC_EXTRAS` |
| `POST /threads/:id/interrupt` | agent | Was built by `threadAction('interrupt')` and typed `Ok \| {thread}` |

`threadAction()` now covers hide, restore and read only and types them `{thread}` (that is what
the agent always returned); `POST /threads/:id/read` has its body `{node_id?}` in the table.

### Schemas that stripped fields

- `Thread.has_unread` and `Thread.thread_kind` (`'NODE'`, `THREAD_KIND_NODE`), both optional.
  The agent's `ThreadJson` is `Thread` with both required.
- `UpdateInfo` gains `downloading`, `downloading_version`, `download_error`, `can_download` and
  `apply_after_download` (optional). The server's `UpdateStatus` is `UpdateInfo` with them required;
  the web `UpdateStatus` schema is gone.
- `MapItem.mime` (optional, nullable): the attachment's media type. Map selects it from
  `attachments`; the web plays a video from it and keeps the `HEAD` probe for older boxes.

### New contracts

- **User actions** (`convo.ts`): `USER_ACTION_KEY`, `UserActionType` (setup, oauth),
  `UserActionRequest`, `UserActionState`, `UserActionData`, `userActionRequestOf()`, and
  `ActionNodeData.user_action`. A setup or sign-in prompt is an `action` node carrying
  `user_action` with `pending_user_response` set. Apps builds the request; the agent stores and
  settles it (`user-actions.ts` re-exports the shared schemas); the web reads it with the shared
  schema (unknown states read as pending).
- **Ports** (`interfaces.ts`): `UserActionsPort` (installEnded, needsSignIn, signedIn, removed),
  `AgentModule.userActions`, `AppsDeps.convo`, and `AgentApi.updateNode(id, NodePatch)` (with
  `mergeData`) so modules can patch a node they appended. Every fake agent implements it.
- **Long jobs** (`long-jobs.ts`): `LongJob`, `LongJobCreate`, `LongJobStatus`, `LongJobMode`,
  `LongJobSources`, `LongContextState`, `LongJobsQuery`, `LongJobList`, `LongJobResponse`,
  `LONG_JOB_ACTIVE`, `longJobOpen()`. `CONTEXT_PURPOSES` lists `long_job`, and
  `ContextItemNodeData` gains `long_job_id`, `title`, `status`, `mode` and `input_tokens`.
- **System status**: `SystemStatus.long_context` (`LongContextState`), from
  `agent.longJobs.engineState()`; absent when the agent reports nothing. `StorageStatus` and
  `StorageLevel` move from the server.
- **Events**: `app.updated` `{app_id, from_version, version}` (redeploy), `app.reconnected`
  `{app_id, connection_id}` (a connection that needed sign-in works again, or a reconnect of a
  working one finished), `app.install_ended` `{session_id, app_id, connection_id, status:
  error|cancelled, error}` (a session ended unfinished, including expiry). Apps emits them
  through `reportInstallEnded`/`reportReconnected`; the web refreshes Settings → Apps and tool
  icons on them.
- **Catalog provenance**: `App.unofficial`, `CatalogEntry.unofficial`, `UNOFFICIAL_CATEGORY` and
  `hasUnofficialCategory()`. The signed index may set `CatalogEntry.unofficial`; otherwise apps
  derives it from the categories. An app installed or redeployed from the catalog records the
  catalog's flag (`app_runtime.install_config.unofficial`) and `App.unofficial` reports it, so the
  badge does not change on install; other apps use the manifest categories. The web reads the
  flag and falls back to the category for older boxes.
- **Map item types**: `MapItemType` adds `moodboard`, `table` and `video`
  (`ATTACHMENT_MAP_ITEM_TYPES` lists the types backed by an attachment). Map writes them, and
  migration `0502_item_types.sql` retypes rows stored by earlier builds (`mb:` ids, video
  attachments by mime, Markdown-table previews). The moodboard schemas (`Moodboard`,
  `MoodboardCreate`, `MoodboardCreated`, `MoodboardResponse`, `MoodboardsQuery`, `MoodboardList`,
  `MOODBOARD_MIN_IMAGES`/`MAX_IMAGES`) move from map; the `moodboard_create` tool uses
  `MoodboardCreate`.
- **Feeds** (`apps.ts`): `FEEDS_RECENT_TOOL`, `FEEDS_LIST_TOOL`, `FeedsRecentArgs`,
  `FeedItemRecord`, `FeedStatus`, `FeedsRecentResult`. Connectors' built-in feeds app and
  proactive's feed reader use them.
- **Meeting link** (`system.ts`): `MEETING_START_PATH`, `MEETING_START_PARAMS`,
  `meetingStartHref()` and `parseMeetingStart()`. Proactive's meeting-prep card builds the link
  with it, and Home reads it with it.
- **Config**: `server.oauth_client_metadata` (`auto`, `on`, `off` or an https URL).
  `OT_OAUTH_CLIENT_METADATA_URL` still wins over it.
- **Sandbox and browser**: `UserToolDetail`, `UserToolPatch`, `SkillSource`, `SkillInfo`,
  `ToolIcons`, `BROWSER_PROFILE_RE`, `SiteGrant`, `ProfileAccess`, `BrowserProfiles`,
  `SiteGrantRequest`, `ProfileAccessResponse`.
- **App updates and data**: `AppUpdateRequest`, `ManifestChange`, `AppUpdateResult`,
  `AppUpdateInfo`, `DataSource`, `DataSources`, `PurgeResult`.

### Behaviour changes

- A redeploy (`POST /apps/update`) emits `app.updated` instead of `app.installed`. As a result, a
  redeploy no longer settles sessionless setup prompts the way a real install does.
- Rich map items are told apart by `item_type` only (the web no longer guesses from `mb:` ids,
  file names or caption text). Boxes upgrade their stored rows with migration 0502. A web build
  from before this change rejects the new item types, so web and core must ship together, as
  they always do in one release.
- The web's long-job text helpers moved to `lib/long-job-text.ts`; the jobs come from the typed client.

### Kept as it was

- `[updates] repo` is not part of the `OtConfig` schema, which strips unknown keys. The installer
  writes the key to `opentruffle.toml`, and both `install.sh` and core's update check
  (`packages/server/src/updates.ts`) read it straight from the file; `OT_GITHUB_REPO` overrides
  it, and `cgaspart/opentruffle` is the built-in default.
- There is no `setup`/`oauth` `NodeKind`: prompts are `action` nodes with `user_action`, so
  every client that renders action chips keeps working.
- Feeds stay a built-in app with no setting of their own.
- The supervisor has no long-context method; the state is reported through `SystemStatus`.
- The trainer's lint (`ruff check .`, configured in `python/dream-trainer/pyproject.toml`) is
  separate from the workspace's Biome lint.
