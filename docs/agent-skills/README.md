# Agent skills for opentruffle

These skills teach an external coding agent (Claude Code, Codex, or anything that can run a shell)
to drive an opentruffle box. Each `SKILL.md` has YAML front matter (`name`, `description`) so it can
be dropped into an agent's skills folder as is. `ot load` installs them, self-contained (the docs
they reference are copied into each skill's `references/`):

```sh
ot load skills                      # into ~/.claude/skills and/or ~/.codex/skills (whichever exist)
ot load skills --agent codex        # or --agent claude, --agent all
ot load skills --project            # into ./.claude/skills (and ./.codex/skills) of this project
ot load skills --dir ./skills       # any other folder
ot load examples                    # example apps into ./opentruffle-examples
ot load all --dry-run --json        # both; preview first
```

Rerun it after an update to refresh them. A skill you edited is skipped (exit 1, listed as
`skipped`) unless you pass `--force`. Settings → Coding agents in the PWA shows the same commands
with this box's address filled in.

| Skill | Use it to |
|-------|-----------|
| [`opentruffle-convo`](opentruffle-convo/SKILL.md) | Ask the box's assistant something and read the answer, tool calls and approvals as JSON (`ot convo --json`) |
| [`opentruffle-apps`](opentruffle-apps/SKILL.md) | Scaffold, validate, dry-run and deploy apps (`ot apps create/validate/deploy`) |
| [`opentruffle-ops`](opentruffle-ops/SKILL.md) | Check health, benchmark, switch profiles, air-gap, back up and restore (`ot status/doctor/profile/airgap/backup/restore`) |
| [`opentruffle-api`](opentruffle-api/SKILL.md) | Call the box directly: the OpenAI-compatible `/v1` API, the MCP server at `/mcp`, and the HTTP API |

A machine-readable summary of all of this lives in [`docs/llms.txt`](../llms.txt).

## Connecting

The `ot` CLI is installed on the box (`/usr/local/bin/ot`). On another machine, run it from a
checkout (`pnpm --filter @opentruffle/cli build && node packages/cli/dist/ot.js`).

```sh
ot login                                    # on the box: signs in at http://127.0.0.1:7300
ot scan                                     # find boxes on the LAN (mDNS)
ot connect opentruffle.local --ca ca.crt    # LAN: https://opentruffle.local:7443, local CA
ot login https://box.tail1234.ts.net        # over Tailscale
echo "$OT_KEY" | ot login https://box.tail1234.ts.net --api-key-stdin
```

`ot login` asks for the passphrase once, creates an API key labelled `ot CLI (<host>)` with
the scopes `api, admin, infer, mcp`, and stores only the key in `~/.config/opentruffle/cli.json`
(mode 0600). An agent that should not see the passphrase can use a key the user created in
Settings → Account → API keys instead, through the environment:

| Variable | Meaning |
|----------|---------|
| `OT_URL` | Core's HTTP API URL (`http://127.0.0.1:7300`, `https://opentruffle.local:7443`, `https://<name>.ts.net`, or `unix:/path.sock` for an HTTP API socket — not the installer-only `control.sock`) |
| `OT_API_KEY` | API key (sent as `Authorization: Bearer`) |
| `OT_CA_FILE` | Box CA certificate to pin exclusively (e.g. the LAN CA `/etc/opentruffle/tls/ca.crt`; when set, only this CA is trusted) |
| `OT_CLI_CONFIG` | Where `ot login` keeps the URL and key |

A stored key is only ever sent to the URL it was created for.

## Rules every skill follows

- Always pass `--json` when you parse output. Every command then prints exactly one JSON document
  on stdout. Progress and warnings go to stderr. On failure the document is
  `{"ok": false, "exit_code": N, "error": {"message": "...", "code"?: "...", "status"?: 401}}`.
- Branch on the exit code, not on the text:

  | Code | Meaning | What to do |
  |------|---------|------------|
  | 0 | success | |
  | 1 | failure (the run ended in error, a check failed, the server refused) | read `error`, do not retry blindly |
  | 2 | usage error | fix the command line (`ot <command> --help`) |
  | 3 | not connected: no key, rejected key (401/403), untrusted TLS certificate | ask the user to run `ot login`, or for a key or the CA file |
  | 75 | temporary: box unreachable, engines loading, 429/503, or **a run waiting for an approval** | for approvals see `opentruffle-convo`; otherwise retry with backoff |
  | 124 | timed out (`--timeout`) | the run may still be going: `ot convo wait <run-id>` |
  | 130 | interrupted | |

- Never approve a tool call, reset a thread with `--hard`, factory reset, restore a backup or turn
  air-gap off unless the user asked for exactly that in this conversation. Destructive commands
  refuse to run without a terminal unless you pass `--yes`. Pass it only on the user's instruction.
- `ot help exit-codes` prints the table above, and `ot <command> --help` documents every option.
