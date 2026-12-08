# Contracts changelog

Changes to `@opentruffle/shared` made to close the contract gaps recorded in the wave merge notes
(w1–w4). Every change is backward compatible: new routes, new optional fields, new exports, or
schemas that accept everything the old ones did. Each entry says what moved into the contract,
which producers and consumers switched to it, and, where a workaround stays, why it is right.

## Events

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

## Routes

| Route | Owner | Replaces |
|---|---|---|
| `GET /approvals`, `GET /approvals/:id` | agent | Web/CLI replaying `approval.*` events to rebuild an approval (web: `GET /approvals/:id`; CLI: `ot approvals list`, and `ot convo`/`wait` fill approvals the stream missed with `?run_id=`) |
| `GET /runs/:id` (+ `retry_of`, `retried_by`) | agent | CLI scanning thread nodes to find core's retry of a fence-lost run |
| `GET /system/backups` (+ `last_restore`), `POST /system/restore` (+ `staged_at`) | server | `ot restore` stopping core and swapping the DB as root |
| `POST /dreams/doctor` | dream | `ot dream doctor` composing the Dream module itself |
| `POST /apps/bundles` (+ install kind `upload`) | apps | `ot apps deploy` refusing a local dir when core is remote |
| `GET /secrets`, `PUT/DELETE /secrets/:key` | server | Settings → Privacy, Notifications and Ambient telling the user to edit the vault by hand |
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

## Auth and remote access

**Login returning a token.** Resolved: `LoginRequest.return_token?`; `LoginResponse.token?`
is set only when asked. `SESSION_COOKIE_NAME` is shared. The CLI sends `return_token` and no
longer depends on `Set-Cookie`; older cores still work through the cookie.

**LAN CA bootstrap.** Resolved: `RemoteStatus.lan_ca_sha256` (SHA-256 of the CA's DER, hex) is
shown in Settings → Remote and by `ot remote status`; `ot status` run on the box prints it from
`/etc/opentruffle/tls/ca.crt` without a login, so a person whose first client is the CLI has an
out-of-band value. `GET /system/lan/ca.crt` also sends `x-ot-ca-sha256`.
`ot login --ca-fingerprint <sha256>` / `--fetch-ca` fetch the CA over an unverified connection
(only that request) and pin it only when the fingerprint matches or the person confirms it. The
response must be exactly one PEM certificate with `CA:TRUE`; a bundle (the box's CA followed by
another), extra PEM blocks or other data are refused, and only the certificate that was
fingerprinted, re-encoded from its DER, is saved as `ca_file`.

## Settings

**Partial settings schema.** Resolved: `SettingsPatch` (keys optional, top-level defaults
removed so a missing key stays missing) is the `PUT /settings` body.

**Notify and ambient credentials.** Resolved: the `SecretKey`s `notify.telegram.bot_token`,
`notify.ntfy.{token,username,password}` and `ambient.homeassistant.{url,token}` now have writers:
Settings → Notifications (Telegram bot token; ntfy token, or user name and password) and
Settings → Ambient (Home Assistant address and token, shown with the Home Assistant provider)
use the same set/replace/remove field as Settings → Privacy (`PUT`/`DELETE /secrets/:key`, values
never read back). The notify (`TELEGRAM_VAULT_REF`, `NTFY_VAULT_REF`) and ambient
(`HA_VAULT_REF`) docs point at those keys; the connector-connection fallbacks stay.

## Memory

**Point-in-time listing.** Resolved: `GET /memory/items?as_of=<ms>` lists only the versions
valid at that instant (the bi-temporal test retrieval uses: not retracted, started by then, not
yet ended; retracted rows never), and the response echoes `as_of`. Settings → Memory "True on
<date>" asks for it and pages normally; when the echo is missing (an older core ignored the
parameter) it falls back to pulling every version (up to 40 pages) and working the snapshot out
itself.

## Map

**Recency on the compact map.** Resolved: `MapResponse.occurred_at` is an optional array,
index-aligned with `items`, holding each point's `occurred_at` (null when it has none). A
parallel array rather than a sixth tuple element, because older clients parse the five-element
`MapPoint` tuple strictly. `packages/map` fills it (and bumps the ETag prefix so bodies cached
from an older core are refetched); the web Map sizes every point from it, in both views, and
keeps the Now-view plus `GET /map/items` lookups only for cores that do not send it.

## Module ports (`interfaces.ts`)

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

## Nodes and approvals

**Approval node role.** Resolved: `NODE_ROLE_BY_KIND` fixes `action` and `approval` nodes to
role `event`. `ApprovalNodeData` gains optional `state`, `tool`, `tool_call_id`, `note` and
`trigger`; the agent mirrors decisions onto the node. Web reads `node.data.state` and fetches
`GET /approvals/:id`. Documented: web falls back to event replay against older cores.

## Calendar and email

- **Calendar events API.** Resolved: `CALENDAR_LIST_EVENTS_TOOL`, `CalendarListEventsArgs`,
  `CalendarEventRecord`, `CalendarListEventsResult`. CalDAV produces them; proactive consumes
  them. Documented: proactive keeps the context-item fallback for calendar apps that do not
  expose the tool.
- **Email attachment download.** Resolved: Gmail and IMAP expose a `download_attachment` tool
  that stores the file through `AttachmentWriter` (cap `MAX_EMAIL_ATTACHMENT_BYTES`) and returns
  the attachment metadata. Documented: `ImapSession.download` is optional, because test and
  fake sessions do not implement it; the tool then reports it unsupported.

## File formats

**Benchmark and doctor JSON schemas.** Resolved:
- `BenchmarkFile`, `HostDoctorReport` and `HostDoctorCheck` describe the files `ot doctor` writes.
  The CLI types are now aliases, and `benchmark.json` is validated before it is written.
- `DreamDoctorReport`/`DreamDoctorCheck` describe the trainer's report. Dream extends it with a
  required `ok`. `schemas/trainer-doctor.schema.json` is generated for the Python trainer.
- `UpdateLastResult` describes `last-result.json`, which the updater writes and core reads.

## Still documented, not changed

- **Meeting audio/mp4**: fragmented MP4 chunks cannot be decoded one by one, so live
  transcription accepts webm/ogg/wav only.
- **App-token validator**: routes with `auth: 'app_token'` are still checked by the apps package,
  not by a shared validator. Only apps mints and checks these tokens, so a shared validator
  would just move apps' code into shared.
