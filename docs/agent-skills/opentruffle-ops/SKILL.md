---
name: opentruffle-ops
description: Operate an opentruffle box with the `ot` CLI - status, `ot doctor` health checks and benchmark (doctor.json, benchmark.json), model downloads, engine profile switches, air-gap mode, remote access, backups and restore, updates, logs, API keys and devices.
---

# Operating an opentruffle box

Most commands talk to core over its HTTP API (`http://127.0.0.1:7300` on the box).
The installer and local Dream controls also use the owner-only Unix socket at
`<data>/run/control.sock`. Run `ot doctor`, `ot models` and local Dream commands **on the box**
as the service user, `sudo -u opentruffle ot …` or the desktop owner. `ot restore` goes through
core when core is reachable and the CLI is signed in with the `admin` scope; otherwise it runs on
the box as root or as the service user.

## Health

```sh
ot status --json        # engines, profile, slots, tok/s, memory, Dream mode, air-gap, remote
ot doctor --json        # full check + benchmark; exit 1 if any check failed
ot logs --unit ot-llm-core --tail 500
```

`ot doctor` needs no login. It checks the config, the data directory and free disk, the models
for the active profile, core, every engine's `/health`, the Gufo flags (turbo/max), and the
air-gap rules. It also runs a fixed ~2,500-token prompt to measure prefill and decode speed, a
tool-call canary (`add_numbers(17, 25)`), and the KV cache + compute memory from the engine log. It writes:

- `/var/lib/opentruffle/doctor.json`: `{version, ok, generated_at, host, profile, checks: [{name, status: pass|warn|fail|skip, detail, data?}], benchmark, files}`
- `/var/lib/opentruffle/engines/benchmark.json`: `{prefill_tok_s, decode_tok_s, ttft_ms, kv_compute_bytes, kv_budget_bytes, ctx_total, …}`.
  The installer reads `kv_compute_bytes` and lowers the core context when it is above 16 GiB.

Use `--no-benchmark` for a quick check and `--out-dir DIR` to write both files elsewhere (for
example when you cannot write the data directory). The installer runs `ot doctor` and stops on a
non-zero exit.

## Models

```sh
sudo -u opentruffle ot models pull --profile standard [--include-dream-base] [--update]
ot models list --json
ot models verify [--quick]
```

Downloads resume, and every file is checked against the Hub's sha256. Pulling is refused while
air-gap mode is on. Ctrl-C exits 130, and the same command resumes.

## Profiles

| Profile | Engine | Notes |
|---------|--------|-------|
| `standard` | llama.cpp, Qwen4-35B-A3B UD-Q6_K_XL | default; Dream updates weights |
| `lean` | llama.cpp, UD-Q4_K_XL | less memory, no reranker |
| `turbo` | Gufo | ~3.4x prefill; Dream adapters inactive |
| `max` | Gufo, Qwen3.8-Flash-Next | 65–95 GB; Dream off |

```sh
ot profile                         # the active one
ot profile turbo --wait --json     # switch through core; waits until the chat engine is healthy
```

Core checks models and memory first and rolls back if the new engine fails (exit 1). Exit 124 means
the engines were not ready within `--timeout` (default 900 s). The switch interrupts running
answers for a few minutes, so confirm with the user first.

## Air-gap and remote access

```sh
ot airgap status --json     # exit 1 if air-gap is on but traffic is not blocked
ot airgap on --json         # nftables drop, Tailscale down, cloud features off
ot airgap off --json
ot remote status --json     # Tailscale state, URLs
ot remote on [--login-server https://headscale.example]
```

Turning air-gap off or remote access on changes the box's exposure. Do it only on the user's
explicit request.

Air-gap mode blocks the internet for the service user and its containers. The local network
stays reachable, and turning it on also turns remote access off, so a session over Tailscale
ends. `ot airgap status` and every switch make one test connection to `1.1.1.1:443`: it must
fail while air-gap is on.

## Backups and restore

```sh
ot backup --json                         # snapshot now → <data>/backups/opentruffle-<date>.sqlite.zst
ot restore --list --json                 # the box's backups, newest first
ot restore latest --yes                  # or a date (2026-12-01)
ot restore 2026-12-01 --extras --yes     # also adapters/ and vault/
sudo ot restore /path/to/backup.sqlite.zst --yes   # a file path, --local or core down: on the box
```

Through core, `ot restore` asks core to check and stage the snapshot; core restarts and swaps it
in before it opens the database, and the command succeeds only once the restarted core confirms
it applied that backup (if the restored backup predates your current CLI key, core returns 401 and
`ot restore` advises you to run `ot login`). On the box (core down, `--local`, `--no-start` or a
file path) it stops `opentruffle-core`, puts the backup in place and starts core again. Either way
the current database is kept as `db/opentruffle.sqlite.pre-restore-<timestamp>` (with its WAL). It
discards everything since the backup from the live database, so restore only when the user asks for
it.

Tell the user two things before a restore. The passphrase and the recovery codes go back to what
they were when the backup was made. Through core, devices, API keys and passkeys revoked since the
backup stay revoked; a restore done on the box puts the database back exactly as it was, so
anything revoked since then has to be revoked again.

Backups are not encrypted, are kept on the box's own disk and do not include attachments. Copy
them elsewhere if the user wants protection against a failed disk.

## Factory reset, updates

```sh
ot reset --yes [--all]      # erase all data; --all also deletes the models. Only on explicit request.
ot update check --json      # asks now, even with daily checks off
ot update status --json     # last check, download, last update's outcome (rollbacks too)
ot update download --json   # stage the release in the background
ot update apply --json      # signed release; downloads first if needed; rolls back on failure
```

## Keys, devices, settings

```sh
ot keys list --json
ot keys create "Home Assistant" --scope infer --json   # the key is printed once
ot keys revoke <id>
ot devices list --json
ot devices clear-other --yes   # = `ot users clear-other`: sign out every other device
ot settings get dream --json
ot settings set quiet_hours '{"start":"23:00","end":"07:30"}'
```

## Dream (nightly learning)

```sh
ot dream status --json
ot dream run-now                # start tonight's Dream now
ot dream wake                   # abort one in progress
ot dream activate base          # roll back to the base model (or an adapter id)
sudo -u opentruffle ot dream doctor   # smoke test; exit 1 → insights-only mode
```

On the box, add `--local` to `status`, `run-now`, `wake` or `doctor` to use the control socket.
Local status reads preserve scheduler idleness. After a manual start, check the dated history
entry for its final outcome.

`ot dream doctor` temporarily stops the core and embedding engines. It trains five synthetic
steps, converts the result, serves it once and restores the engines. Inspect the JSON result
for a successful serve check and verify chat afterward. A skipped smoke test is inconclusive.
Standalone checks are for a stopped service. If a running core lacks the doctor route, update
it before retrying. For scheduled acceptance checks, see
[unattended verification](../../install.md#verify-an-unattended-window). Preserve skipped nights
as skips when counting trained adapters.
