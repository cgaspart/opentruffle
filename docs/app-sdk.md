# Building opentruffle apps

An opentruffle app gives the assistant one or both of these:

- **Tools**: the app's foreground part, an MCP server.
- **Context**: the app's background part, a periodic cycle that prints JSONL.

opentruffle installs the app, runs it in a sandbox, stores its credentials in the vault and calls its tools as `<app>.<connection>.<tool>`, for example `gmail.work.search`.

This page covers:

1. The manifest
2. The runtime contract (environment, MCP server, JSONL)
3. The Python SDK
4. OAuth and secrets
5. Publishing to the catalog

The template in `templates/app-python/` is a complete working example. The integration tests install it and talk to it over MCP (`packages/apps/test/roundtrip.test.ts`).

## 1. The manifest: `opentruffle.app.yaml`

```yaml
manifest_version: 1
bundle_id: dev.example.hello       # reverse DNS; the last segment names the tools (hello.*)
name: Hello
version: 0.1.0
description: Greets people.
phosphor_icon: hand-waving         # icon when no `icon` file is given
connections: multi                 # single (default) | multi: several accounts per app

# Where the code comes from (pick one; neither only for local process apps, see Runners):
image: ghcr.io/example/hello:0.1.0 # an OCI image, pinned by digest at install
build: { containerfile: Containerfile, context: . }   # or build from source with Podman (paths stay inside the app)

foreground:                        # the MCP server (tools)
  mcp: { port: 8080, path: /mcp }  # where it listens inside the container
  command: ["python3", "-m", "hello_app", "serve"]   # opentruffle extension, see below

background:                        # the context cycle
  command: ["python3", "-m", "hello_app", "cycle"]
  default_schedule: { kind: interval, every: 1h }

install_steps: [...]               # see below
permissions_default: read_only     # default | read_only | read_write | auto_review
network: { egress: [api.example.com] }
requires_internet: true            # false keeps the app running in air-gap mode
categories: [productivity]
skills: [skills/led-scenes]        # SKILL.md folders bundled with the app (see Skills)
```

Each app needs at least one of `foreground`, `background` or `remote_mcp`. A `remote_mcp` app runs nothing locally, so it cannot declare `foreground` or `background` as well.

`foreground.command` is an opentruffle extension to the shared manifest schema. It is the argv that starts the MCP server when the app runs as a plain process, without Podman (local installs and development). Container apps can omit it and rely on the image `CMD`.

`permissions_default` only takes effect when the manifest sets it explicitly. Without it, new connections follow the global permission (`default`).

`network.egress` is a declaration, not an enforced allowlist. opentruffle does not filter an app's connections per host today: a container app on the `ot-apps` network can reach any address, whatever the list says. The list has one effect. A background-only app that declares `network` with an empty `egress` list, or that sets `requires_internet: false` and lists no hosts, runs its cycle with `--network none`. `ot apps validate` warns when `requires_internet` is true and the list is empty. List the hosts your app really contacts, so the person installing it can see them, and do not rely on the list to contain an app you do not trust.

`default_schedule` takes the same forms as schedules elsewhere:

- `{kind: interval, every: 15m, daily_window: ["08:00", "22:00"]}`
- `{kind: times, run_times: ["07:30"]}`
- `{kind: cron, expr: "0 * * * *"}`
- `{kind: always, restart_backoff: 10s}`: `background.command` is a long-running process, one per connection. It has no time limit, its JSONL is read the same way as a cycle's, and it is restarted `restart_backoff` (default 10 s) after it exits, doubling while it keeps exiting within 10 minutes (at most 10 minutes). It stops when the connection is removed, disabled or needs to sign in again, and starts again after a reconnect.

### Skills

`skills` lists folders, relative to the app, that each hold a `SKILL.md` (YAML front matter with `name` and `description`, then instructions for the agent). At install and on every update, each folder is copied to `<data_dir>/skills/<name>/` (symlinks are skipped; 5 MiB and 200 files per skill) and registered for `skill_read`. For image-only apps the folders are copied out of the image, relative to its `WORKDIR`. If another app already has a skill with that name, the copy is named `<app>-<name>`. Uninstalling the app removes its skills.

### Install steps

Steps run in order when an app is installed and again for each new connection. Use `scope: install` for steps that run once per app. Consecutive `text` and `secret` steps appear as one form. `welcome` steps are shown when the install finishes.

| type | fields | stored as |
|---|---|---|
| `text` | `id`, `label`, `placeholder`, `help`, `validator` (regex), `optional` | `OT_CONFIG_<ID>` |
| `secret` | `id`, `label`, `help` | vault → `OT_SECRET_<ID>` |
| `oauth` | `provider: {authorize_url, token_url, client_id, scopes, extra_params}` or `provider: {discover: true}` | vault → `OT_OAUTH_ACCESS_TOKEN` |
| `device_code` | `provider: {device_authorization_url, token_url, client_id, scopes}` (RFC 8628) | vault → `OT_OAUTH_ACCESS_TOKEN` |
| `files` | `id`, `label`, `dest` (relative to `/data`), `accept`, `multiple` | files under `/data/<dest>` |
| `browser_login` | `url`, `profile` | a signed-in browser profile, used through opentruffle's browser tools |
| `bash` | `run`, `timeout_s` (default scope `install`) | runs `sh -c` with earlier answers in its environment: in the app's container for Podman apps; for apps run as processes (see Runners) it runs on the host, unsandboxed, in the app directory |
| `welcome` | `markdown` | shown when the install finishes |

PKCE cannot be turned off. OAuth 2.1 requires it.

For `files` steps, the PWA sends each answer as `{"<id>": [{"name": "cert.pem", "data": "<base64>"}]}`. Each file may be up to 50 MB, and path components in names are stripped. A `browser_login` step finishes when the PWA answers `{"done": true}`.

## 2. Runtime contract

### Runners

- **Podman** is used whenever Podman is available and the app has an `image` or `build`. The app runs as a rootless container with these limits:

  | Setting | Value |
  |---|---|
  | Network | `ot-apps` (or `--network none` for offline background-only apps); `--add-host=host.containers.internal:127.0.0.1` |
  | Root filesystem | read-only, `/tmp` as tmpfs |
  | Memory | 512 MiB |
  | Processes | 256 |
  | Capabilities | none (`--cap-drop all`, `no-new-privileges`) |
  | User namespace | `--userns keep-id --user <uid>:<gid>` |
  | Data | `/data` volume |
  | Core context socket | `/run/opentruffle/context.sock` (dedicated Unix socket serving `POST /api/apps/context` only) |

  Images larger than 200 MiB are refused. Secret values reach the container as `-e NAME` flags, with the values taken from the podman client's environment, so they never appear in `ps` or on disk.

  On Linux the MCP port is never published to the host. Under rootless Podman the `ot-apps` bridge is only reachable inside Podman's network namespace, so core runs a small relay inside that namespace (`podman unshare --rootless-netns`). For each foreground container the relay listens on a Unix socket in a private directory and forwards to the container's `ot-apps` address; core reaches the socket through an in-process proxy on an ephemeral `127.0.0.1` port that only forwards requests carrying the connection's app token. An app whose port cannot be relayed is not started. Only where there is no rootless network namespace to enter (a remote Podman client, such as a Podman machine on macOS during development) is the port published on `127.0.0.1` with a random host port instead. Either way, every request carries the connection's app token.
- **Process** runs the app as plain host processes. It gives no isolation beyond a scrubbed environment, so it is used only in dev mode, or for an explicit local path on a box without Podman. Code from a git URL always runs in a container outside dev mode: it needs Podman and a `build` or `image`, and the install is refused otherwise. The app runs as a child process:
  - with a scrubbed environment (only `PATH`, `HOME`, `LANG`, `TZ`, `TMPDIR` and the `OT_*` variables);
  - in its source directory, as its own process group;
  - with its MCP server bound to `127.0.0.1` on a free port.

### Environment

| variable | meaning |
|---|---|
| `OT_APP_ID` | the bundle id |
| `OT_CONNECTION_ID`, `OT_CONNECTION_LABEL` | which account this process serves |
| `OT_DATA_DIR` | persistent data: `/data` in containers. Keep per-connection files under `connections/<id>/` |
| `OT_CORE_URL` | base URL of opentruffle (`unix:///run/opentruffle/context.sock` in containers, `http://127.0.0.1:<port>` for local processes) |
| `OT_APP_TOKEN` | this connection's app token (`ot_app_…`) |
| `OT_MCP_HOST`, `OT_MCP_PORT`, `OT_MCP_PATH` | where the foreground server must listen |
| `OT_MCP_URL` | the app's own foreground server (set for background cycles, so a cycle can call its tools) |
| `OT_CONFIG_<ID>` | answers to `text` steps (ids upper-cased, non-alphanumerics → `_`) |
| `OT_SECRET_<ID>` | answers to `secret` steps |
| `OT_OAUTH_ACCESS_TOKEN`, `OT_OAUTH_TOKEN_TYPE`, `OT_OAUTH_EXPIRES_AT` | the connection's current OAuth token |

opentruffle refreshes OAuth tokens itself. Because tokens are passed in the environment, the foreground server is restarted about five minutes before its token expires, and each background cycle starts with a fresh token.

### Foreground: the MCP server

- **Transport.** Serve MCP over streamable HTTP at `OT_MCP_HOST:OT_MCP_PORT` + `OT_MCP_PATH`. Plain `application/json` responses are enough, and a stateless server is fine. opentruffle uses protocol version 2025-11-25 and also accepts 2025-06-18 and 2025-03-26.
- **Authentication.** Require `Authorization: Bearer $OT_APP_TOKEN` on every request. opentruffle always sends it, and it keeps other processes on the host or the app network from calling your tools.
- **Origin.** Reject requests whose `Origin` header is not loopback (DNS-rebinding protection).
- **Annotations.** Mark tools that change nothing with `annotations.readOnlyHint: true`. opentruffle runs those without asking. Every other tool counts as a write and follows the connection's permission level. Tools that spend money set `_meta["dev.opentruffle/payment"] = true`.
- **Idle shutdown.** opentruffle starts the server when a tool is first needed and stops it after 10 minutes without use.

### Background: JSONL on stdout

Each run of `background.command` is one cycle. Write one JSON object per line on stdout. Any line that is not valid JSONL is logged and ignored, so send diagnostics to stderr.

```json
{"type":"context","content":"Recovery 82%, slept 7h40","uris":["whoop://cycle/123"],"priority":"normal","external_id":"cycle-123","occurred_at":1765190000000}
{"type":"log","level":"info","msg":"synced 3 cycles"}
{"type":"auth_failure","detail":"refresh token revoked"}
```

- **`context`** submits one item. `priority` is `low`, `normal`, `high` or `urgent`. Items with the same `external_id` are deduplicated per connection, so it is safe to re-send. `occurred_at` is in milliseconds.
- **`auth_failure`** reports that the credentials were rejected. After three consecutive auth failures, whether from cycles or from tool calls answered with 401, opentruffle:
  - marks the connection `needs_auth`;
  - pauses its cycles and tools;
  - posts a "Sign in again" card and a high-priority push.

  Reconnecting in Settings clears all of this. Any successful cycle resets the counter.
- **Exit code.** A non-zero exit records an error with the last lines of stderr. The time limit for a cycle is 10 minutes (none for `{kind: always}` processes).

### Pushing context outside a cycle

```http
POST /api/apps/context
Authorization: Bearer $OT_APP_TOKEN
Content-Type: application/json

{"content": "Package delivered", "uris": ["https://track/1"], "priority": "high", "external_id": "pkg-1"}
```

The response is `202 {"id": "...", "deduped": false}`. The server answers `401` for an unknown token and `403` while the connection is disabled or needs sign-in.

## 3. The Python SDK (`sdk/python/opentruffle_app`)

The SDK uses only the standard library and needs Python 3.12 or later.

```python
from typing import Annotated
from opentruffle_app import App, CycleContext, ToolContext, ToolError

app = App("hello", version="0.1.0", instructions="Greets people.")

@app.tool(read_only=True, title="Greet")
def greet(ctx: ToolContext, name: Annotated[str | None, "Who to greet"] = None) -> str:
    """Return a friendly greeting."""          # becomes the tool description
    return f"Hello, {name or ctx.config('name') or 'friend'}!"

@app.tool(destructive=True, payment=True)
def order(item: str, quantity: int = 1) -> dict:
    if quantity < 1:
        raise ToolError("quantity must be positive")   # an isError result the model can read
    return {"ordered": item, "quantity": quantity}     # dicts become structuredContent

@app.cycle
def cycle(ctx: CycleContext) -> None:
    since = ctx.state.get("cursor")                    # persisted in connections/<id>/state.json
    for item in fetch_new(ctx.secret("api_key"), since):
        ctx.submit(item.text, uris=[item.url], external_id=item.id)
    ctx.state["cursor"] = latest_cursor()

if __name__ == "__main__":
    app.main()            # python -m hello_app serve | cycle | tools
```

- **Schemas.** Input schemas come from the type hints. Supported types are `str`, `int`, `float`, `bool`, `list[...]`, `dict[str, ...]`, `Literal[...]`, `X | None`, `TypedDict` and `Annotated[T, "description" or {json-schema}]`. Pass `schema=` to supply one yourself. Arguments are validated before your function runs.
- **Tool context.** A parameter named `ctx` or typed `ToolContext` is injected and left out of the schema. It provides `secret()`, `config()`, `oauth_token`, `env.connection_dir` and `submit_text()`.
- **Cycle context.** `CycleContext` provides:
  - `submit()`, `auth_failure()` and `log()`;
  - `secret()`, `config()` and `oauth_token`;
  - `state` and `save_state()`;
  - `call_tool(name, args)`, which calls the app's own foreground server through `OT_MCP_URL`.

  State is saved when the cycle returns normally. Raise `AuthFailure("…")` to report rejected credentials. `print()` inside a cycle goes to stderr, so it cannot corrupt the JSONL stream.
- **Command line.** `opentruffle-app module[:attr] serve|cycle|tools` runs an `App` from any module without a `__main__.py`.

To try an app locally:

```sh
OT_CONFIG_NAME=Ada python -m hello_app cycle      # prints JSONL
OT_MCP_HOST=127.0.0.1 OT_MCP_PORT=8080 python -m hello_app serve
```

To build and ship one with the `ot` CLI:

```sh
ot apps create ./hello-app --name "Hello"   # scaffold from templates/app-python
ot apps validate ./hello-app                # manifest and files
ot apps deploy ./hello-app --dry-run        # the plan: request, install steps, missing answers
ot apps deploy ./hello-app --answer name=Ada
ot apps deploy ./hello-app --update         # redeploy in place, keeping connections and data
ot apps deploy ./hello-app --replace --yes  # uninstall (data kept) and install again
```

A local directory is installed from core's own disk when core runs on the same machine; against
a box elsewhere, `ot apps deploy` packs the directory and uploads it (`POST /api/apps/bundles`,
or `--upload` to force it). Uploaded code is treated like a git checkout: outside dev mode it
runs in a container, so it needs a `build` or an `image`. `--update` keeps the app's
connections, sign-ins, permissions, schedules and data, and is refused when the new manifest adds
or changes install steps the existing connections cannot answer; use `--replace` then.
Settings → Apps → **Update** does the same from the PWA. `ot load examples` copies complete
example apps to start from.

## 4. OAuth, secrets and the vault

- **Remote MCP servers.** Install a remote server by its URL. opentruffle probes it unauthenticated. On a 401, it:
  1. reads the RFC 9728 protected-resource metadata and the authorization server's RFC 8414 or OIDC metadata, and requires S256 PKCE;
  2. registers a client: dynamic client registration (RFC 7591), the client ID metadata document `/api/oauth/client-metadata.json` when the box is publicly reachable, or a client ID the user pastes;
  3. runs the authorization-code flow with PKCE, `state`, the RFC 8707 `resource` indicator and RFC 9207 `iss` validation.

  The redirect URI is `<public url>/api/oauth/callback`.
- **App OAuth steps.** Give `authorize_url`, `token_url` and a `client_id`, or `discover: true` with an issuer.
- **Tokens.** Tokens are refreshed shortly before they expire, with one refresh per connection at a time, because providers rotate refresh tokens. A refresh the server rejects (a revoked refresh token, `invalid_grant`, …) counts as an auth failure, for remote MCP servers as well as for container and process apps, whether it happens before a cycle or before a tool call.
- **During install.** Credentials collected by install steps (secrets, tokens, client secrets, the PKCE verifier) are kept in the vault under the session while it waits for the user, and deleted when the session ends. The database only holds the non-secret progress.
- **The vault.** All secrets live in `<data_dir>/vault/vault.age`, a standard [age](https://age-encryption.org) file. Its X25519 key is 32 random bytes:
  - in production, sealed with `systemd-creds` and loaded through `LoadCredentialEncrypted=vault`;
  - in dev mode, in a `0600` key file.

  Apps never see the vault. They get only their own connection's values, through the environment.
- **Removing a connection.** This deletes its secrets, tools and schedule. What it brought in stays unless the removal also asks for it to be deleted ("Also delete what it brought in" in Settings → Apps, `purge_data=true` on the API), which deletes its context items and files as well.

## 5. The catalog

No catalog has been published yet, so the App Store in Settings → Apps is empty; this section describes the format core expects.

The App Store index is an `index.json` holding a `CatalogIndex`. Core fetches it from a built-in address (`DEFAULT_CATALOG_URL` in `packages/apps/src/catalog.ts`, an `apps` repository next to the release repository). Each entry pins the image digest. The index is signed with minisign as `index.json.minisig` and verified against `/etc/opentruffle/minisign.pub` (the release key the installer placed there), or `$OT_APPS_PUBKEY`.

The manifests are covered too. Give each entry a `manifest_sha256` (hex SHA-256 of the manifest file) inside the signed index, or publish a detached `<manifest>.minisig` signed with the same key; a manifest that matches neither is refused. Outside dev mode, entries for image apps must pin `digest`.

Sign it with an **Ed25519** key: `minisign -G -E` on minisign 2.x, which otherwise defaults to SLH-DSA keys that opentruffle does not accept. Outside dev mode, an index without a valid signature is ignored. In air-gap mode the catalog is turned off entirely.

Installed apps follow the digest in the catalog, or the tag they were installed from. When it changes, opentruffle:

1. pulls the new image;
2. restarts the app's servers;
3. re-indexes its tools;
4. posts an "updated" card.
