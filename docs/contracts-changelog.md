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
| `GET /approvals`, `GET /approvals/:id` | agent | Web/CLI replaying `approval.*` events to rebuild an approval |
| `GET /runs/:id` (+ `retry_of`, `retried_by`) | agent | CLI scanning thread nodes to find core's retry of a fence-lost run |
| `GET /system/backups`, `POST /system/restore` | server | `ot restore` stopping core and swapping the DB as root |
| `POST /dreams/doctor` | dream | `ot dream doctor` composing the Dream module itself |
| `POST /apps/bundles` (+ install kind `upload`) | apps | `ot apps deploy` refusing a local dir when core is remote |
| `GET /secrets`, `PUT/DELETE /secrets/:key` | server | Settings → Privacy telling the user to edit the vault by hand |
| `GET /system/exports/:token` | server | Export download path hard-coded in server and web |
| `GET /meetings`, `GET /meetings/:id`, `GET /meetings/:id/transcript` | speech | No read API for meetings |

Notes:
- **Restore**: core stages `<data>/restore/staged.sqlite` + `pending.json`, answers 202 and
  restarts (SIGTERM under systemd, `restarting: true`); `applyStagedRestore` swaps it in at
  start, before the database opens. The CLI goes through core when it is reachable and logged in,
  and keeps the local path for `--local`, `--no-start`, a file path, or core down.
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
shown in Settings → Remote; `GET /system/lan/ca.crt` also sends `x-ot-ca-sha256`.
`ot login --ca-fingerprint <sha256>` / `--fetch-ca` fetch the CA over an unverified connection
(only that request) and pin it only when the fingerprint matches or the person confirms it.

## Settings

**Partial settings schema.** Resolved: `SettingsPatch` (keys optional, top-level defaults
removed so a missing key stays missing) is the `PUT /settings` body.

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
