---
name: opentruffle-apps
description: Build and ship apps for an opentruffle box - scaffold from the Python template with `ot apps create`, check the manifest with `ot apps validate`, preview with `ot apps deploy --dry-run --json`, deploy with answers to install steps, redeploy new versions with `--update` (or `--replace`), and manage connections.
---

# Building and deploying opentruffle apps

An app is a directory with an `opentruffle.app.yaml` manifest. Most apps also have a container
(`Containerfile`) whose MCP server provides tools (`foreground`), plus an optional background
cycle that writes context lines (`background`). The manifest reference is `docs/app-sdk.md`. Read
it before you write a manifest by hand.

## Workflow

```sh
ot apps create weather-desk --name "Weather Desk" --description "Local forecasts"   # scaffold
cd weather-desk && $EDITOR weather_desk_app/app.py                                   # write the tools
ot apps validate . --json                                                            # manifest + files
ot apps deploy . --dry-run --json                                                    # the plan, no changes
ot apps deploy . --answer name=Ada --json                                            # install
```

`ot apps create <dir>` copies `templates/app-python`, renames the `hello_app` package to
`<slug>_app`, and sets the bundle id (`--bundle-id`, default `dev.local.<slug>`), the name and
the description. The result validates and deploys as is.

## Validate

`ot apps validate [dir] --json` exits 0 or 1 and prints
`{ok, dir, manifest_file, manifest, problems: [], warnings: []}`. Problems are schema errors,
files the manifest names that do not exist, and paths that escape the app directory. Fix every
problem and rerun until `ok` is true.

## Dry run

`ot apps deploy <source> --dry-run --json` (or `-n`) never contacts core. It prints:

```json
{
  "dry_run": true,
  "ok": false,
  "request": {"source": "/home/me/weather-desk", "kind": "local"},
  "manifest": {"bundle_id": "dev.local.weather-desk", "name": "Weather Desk", "version": "0.1.0",
               "foreground": {"mcp": {"port": 8080, "path": "/mcp"}}, "permissions_default": "read_write",
               "requires_internet": false, "network_egress": []},
  "steps": [
    {"id": "name", "type": "text", "label": "What should Weather Desk call you?", "readiness": "missing",
     "problem": "needs --answer name=…"},
    {"id": "welcome", "type": "welcome", "label": "welcome message", "readiness": "shown"}
  ],
  "problems": ["install step name: needs --answer name=…"],
  "warnings": []
}
```

`readiness` tells you what a real deploy will need:

| readiness | meaning |
|-----------|---------|
| `provided` | you passed an answer or file |
| `missing` | needs `--answer id=value` (or `--file id=path`) when there is no terminal |
| `ask` | will be asked on the terminal |
| `optional` | may be left out |
| `sign-in` | OAuth, device code or browser login: **the user must act** (see below) |
| `runs` | a `bash` step that runs during install |
| `shown` | the welcome message |

Exit code 1 means a real deploy would fail. Fix `problems` first.

## Deploy

```sh
ot apps deploy ./weather-desk --answer name=Ada --json
ot apps deploy ./weather-desk --answers-file answers.json --file credentials=./creds.json   # put secrets in answers.json (chmod 600), not argv
ot apps deploy https://github.com/me/whoop-app.git --label personal
ot apps deploy ghcr.io/me/notes-app:1.2 --kind oci
ot apps deploy https://mcp.notion.com/mcp            # a remote MCP server
ot apps deploy dev.opentruffle.weather                # from the catalog (ot apps catalog weather)
```

- A **local directory** is validated first. When core runs on the same machine
  (`http://127.0.0.1:7300` or an HTTP API Unix socket) it is sent as an absolute path that core reads
  from its own disk. Otherwise (or with `--upload`) the CLI packs it and uploads it to core
  (`POST /api/apps/bundles`), then installs the uploaded bundle.
- Install steps run in order. Text fields take `--answer`; pass secrets via a `0600` `--answers-file`
  (or interactively) rather than `--answer` on the command line so they do not appear in process lists.
  `files` steps take `--file`.
- **Sign-in steps** (`oauth`, `device_code`, `browser_login`) need the user. The CLI prints the
  URL or code on stderr and waits up to `--sign-in-timeout` (default 600 s). Tell the user what
  to open, and do not try to complete the sign-in yourself.
- A successful deploy exits 0 with the session (`status: "done"`, the app id, the connection id)
  and prints the welcome text. Exit 124 means a sign-in timed out. Exit 2 means an answer was missing and there was no terminal to ask.

## Redeploy a new version

```sh
ot apps deploy . --update --dry-run --json     # what changes; nothing is sent for a local dir
ot apps deploy . --update --json               # new code + manifest, same connections
ot apps deploy . --replace --yes               # uninstall (data kept), then install from scratch
```

- `--update` (`-u`) redeploys the installed app with the manifest's `bundle_id` in place: new
  code, image and manifest; the same connections with their answers, sign-ins, permissions,
  schedules and data. It prints `{ok, app_id, from_version, to_version, changes, blockers,
  connections, tools}`. It takes no `--answer`, `--file` or `--label` (exit 2).
- It is refused (exit 1, `error.details.blockers`) when the new version cannot be applied
  without asking the user again: a new required install step; a changed one the connections
  cannot reuse (an OAuth step asking for more scopes or another server, a bash step that runs
  something else, a text step whose new validator rejects a stored answer or that became
  required); a switch to or from a remote MCP server; or `connections: single` while several
  accounts are connected. Use `--replace` then.
- `--replace` uninstalls the installed app (its connections and sign-ins go; what it learned
  stays) and installs the new version, asking every install step again. It needs `--yes`
  without a terminal. Only use it when the user agreed to reconnect their accounts.
- A dry run of `--update` exits 1 when there are blockers or the app is not installed yet.

## After installing

```sh
ot apps list --json
ot connections list --json                       # accounts per app
ot connections add <app-id> --label work         # a second account
ot connections set <conn-id> --permission read_only
ot connections reconnect <conn-id>               # sign in again after an app.needs_auth
ot apps remove <app-id> --yes
```

Permissions are `default` (inherits `global_permission`), `read_only` (blocks write tools),
`auto_review` (reviews write tools and escalates to approval when needed) and `read_write` (allows
write tools directly, except payments above the auto-pay limit and unattended proactive/scheduled
writes unless `allow_proactive_writes` is enabled). Do not raise permissions without the user's
say-so.
