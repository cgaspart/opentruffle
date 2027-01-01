# Installing and operating opentruffle

opentruffle runs on one AMD Strix Halo machine (Ryzen AI MAX+ 395 with 128 GB of
unified memory). `deploy/install.sh` turns an **Omarchy**, **Arch Linux**,
**Ubuntu 26.04**, or **Fedora 43/44** installation into the appliance. It is safe
to run again at any time: it checks what is done, resumes where it stopped, and
changes only what differs.

> **On Omarchy?** See [docs/omarchy.md](omarchy.md) for the one-command desktop
> install (`./install.sh`), Omarchy web app launcher, and Limine / UFW details.

## Requirements

| What | Minimum | Checked by |
| --- | --- | --- |
| CPU | AMD Ryzen AI MAX (Strix Halo), x86_64 | `preflight` (warns on other CPUs, fails on other architectures) |
| Memory | 128 GB (120 GiB usable) | `preflight` |
| OS | Omarchy, Arch Linux, Ubuntu 26.04 LTS (primary), or Fedora 43/44. Ubuntu 24.04 is not supported, even with the HWE kernel: its systemd 255 cannot seal the vault key for the service user and its Podman 4.9 has no Quadlet health notifications. Upgrade it with `sudo do-release-upgrade` first. | `preflight` |
| Kernel | 6.18.4 or newer. On Ubuntu, HWE 6.17.0-19.19+ or OEM 6.14.0-1018+ also work. | `preflight` |
| Kernel config | `CONFIG_HSA_AMD_SVM=y` (all stock kernels) | `preflight` |
| linux-firmware | any version except 20251125, which breaks the GPU | `preflight` |
| systemd | 256 or newer | `preflight` |
| Disk | 300 GB free for `/var/lib/opentruffle` (models), 40 GB for `/home` (images) | `preflight` |

### BIOS settings

Set these before installing:

1. **UMA frame buffer size**: set it to the minimum, 512 MB. With a small
   carve-out the GPU uses GTT, which is shared system memory. The installer
   raises the GTT limit to 112 GiB. A large carve-out locks that memory away
   from the CPU. `preflight` warns when the carve-out is above 1 GiB.
2. **Power mode / cTDP**: use performance (85 W sustained is the reference).
3. **Secure Boot**: either setting works.
4. **TPM**: enable it if you can. When a TPM is present, the vault key is
   sealed to it.

Run the checks without changing anything, from a checkout of this repository:

```sh
sudo bash deploy/install.sh preflight
```

## Install

> **The appliance install has not been tested on real hardware yet.** It changes the kernel command
> line and needs a reboot. On a desktop, use `./install.sh` from a git checkout instead
> ([omarchy.md](omarchy.md)).
>
> Only run an `install.sh` that comes from a release you trust: it runs as
> root, and the minisign key it checks the release against is the one stamped
> into that same file.

Download `install.sh` and its signature from the release, verify the file,
and only then run it:

```sh
curl -fsSLO https://github.com/cgaspart/opentruffle/releases/latest/download/install.sh
curl -fsSLO https://github.com/cgaspart/opentruffle/releases/latest/download/install.sh.minisig
minisign -Vm install.sh -P RWQAXWOAwP1BmMHmbmhwnYgxJkhnBez2w9VmvHl4L75jYojK9i+bRM/O
# must print "Signature and comment signature verified"
sudo bash install.sh
```

**Verify `install.sh` before you run it.** The release workflow signs
`install.sh` with the same minisign key as the tarball and publishes
`install.sh.minisig` next to it. The `-P` value is the base64 key line of the
release key, and you must get it from somewhere other than the file you are
checking: the key embedded in `install.sh` cannot vouch for `install.sh`,
because whoever could replace the file could replace the key inside it too.
This project's key is [`minisign.pub`](../minisign.pub) in the repository, and that
copy is the one to use. Install
`minisign` first if the machine does not have it (`omarchy pkg add minisign`,
`sudo pacman -S minisign`, `sudo apt install minisign`, or
`sudo dnf install minisign`). If the check fails, do not run the file.

To release from your own fork, set the repository secrets
`MINISIGN_SECRET_KEY` and `HF_TOKEN` (a Hugging Face read token from an account
that accepted the FLORES+ terms; the release builds the Dream eval pack with
it) and the variable `MINISIGN_PUBLIC_KEY`, then push a `v<semver>` tag:
`.github/workflows/release.yml` builds the images and the signed tarball. GHCR
creates the image packages as private and the installer pulls them without
credentials, so make each `ghcr.io/<you>/*` package public (package settings →
Change visibility) or the pulls fail with "unauthorized". Verify with the
second line of the `minisign.pub` you generated, and install with
`sudo OT_GITHUB_REPO=<you>/opentruffle bash install.sh`.

To install directly from a local git checkout instead of a signed release, pass `--from-source` (or run `./install.sh appliance` from the repo root):

```sh
sudo bash deploy/install.sh --from-source
```

**To install from a fork, set `OT_GITHUB_REPO=<owner>/opentruffle` on the first
run.** Without it the installer looks for releases under its built-in default,
`cgaspart/opentruffle`. The installer records the
repository as `[updates] repo` in `opentruffle.toml`, and both the in-app
update check and `install.sh update` read it from there, so later updates
need no variable. To move an existing install to another repository, edit
that key and restart core, or run
`sudo OT_GITHUB_REPO=<owner>/<name> install.sh update` once.

**Finish onboarding straight after the install.** Until the first-run setup
has created the account, anyone who can reach the box can complete it and own
the box, and the LAN listener (`https://opentruffle.local:7443`) is on by
default. Install with `--no-lan` if you want only the box itself to be able to
reach onboarding. The same applies after a factory reset.

When `install.sh` is downloaded on its own, it bootstraps:

1. It installs `curl`, `minisign`, `zstd` and `jq`.
2. It downloads the signed release tarball and checks it with the minisign key
   embedded in `install.sh`.
3. It extracts the tarball to `/opt/opentruffle/releases/<version>/`.
4. It runs the installer from inside that release.

An unsigned or tampered tarball is rejected before anything is extracted.

The installer runs these steps in order. Progress is recorded in
`/var/lib/opentruffle/.install-state`.

| # | Step | What it does |
| --- | --- | --- |
| 1 | preflight | Hardware, kernel, firmware, BIOS carve-out and disk checks |
| 2 | packages | Podman, passt, avahi, nftables, minisign, Mesa Vulkan (`vulkan-radeon` on Omarchy/Arch), Tailscale (via `omarchy-pkg-add` / `pacman --needed` on Omarchy/Arch, never `pacman -Syu`) |
| 3 | user | Creates the `opentruffle` system user, sets up subuid/subgid, adds it to `render`/`video` and enables linger. Creates `/var/lib/opentruffle` (mode 0700) and hands the install state over to the user with it. |
| 4 | kernel | Sets `amd_iommu=off ttm.pages_limit=29360128` (any active `ttm.pages_limit >= 29360128`, such as Omarchy's `amd-gpu-memory.conf`, is accepted). Omarchy uses `omarchy-boot-cmdline` + `omarchy-boot-rebuild` (Limine and systemd-boot); Arch supports Limine drop-ins and `/etc/cmdline.d/`; Ubuntu gets a GRUB drop-in (stopping on conflicting IOMMU/`amdgpu.gttsize` options); Fedora uses `grubby` on every boot entry. |
| 5 | power | Selects the performance power profile when `powerprofilesctl` is available |
| 6 | runtime | Installs the release (`/opt/opentruffle/current`, or builds it locally with `--from-source`), Node.js 26 (verified by sha256), and `/usr/local/bin/ot` |
| 7 | config | Writes `/etc/opentruffle/opentruffle.toml`, creates the vault and VAPID keys with `systemd-creds`, and sets up the LAN CA and certificate |
| 8 | images | Pulls every image of the release by digest into the service user's rootless Podman: `llama-vulkan` and `gufo` (whatever the profile, so a later switch in Settings finds both), `searxng`, `browser` and `sandbox`. `dream-trainer` is pulled by core on the first Dream night. |
| 9 | models | Runs `ot models pull --profile P` (plus `--include-dream-base` for the Dream checkpoint). It resumes and verifies sha256. Then downloads the optional reranker model (see below). |
| 10 | evals | Verifies the Dream eval pack the release ships (`evals/`: the 15 likelihood metrics of the promotion gate and the bundled anchors, each file checked against its sha256) and copies it into `/var/lib/opentruffle/evals`. It runs every time and repairs a damaged copy; a new pack makes the doctor step run the smoke test again. Without a pack Dream runs insights-only and Settings → Dreaming says why. |
| 11 | units | Installs the Quadlets, the systemd user and root units, the polkit rule and the Avahi service, writes the engine launch environment for the profile and records the profile |
| 12 | start | Stops the engines the profile does not use, then starts its engines and core, opens port `7443/tcp` to RFC 1918 LANs in UFW when UFW is enabled (such as on Omarchy) and LAN mode is on, enables Tailscale with `opentruffle` as operator, and enables mDNS |
| 13 | doctor | Runs `ot doctor` (lowering the core context to 393216 when the benchmark measures more than 16 GB of KV cache and compute; a missing measurement is reported as a warning), plus `ot dream doctor` (the Dream smoke test, which fails before stopping any engine when the eval pack is missing or damaged) |
| 14 | finish | Prints the onboarding URLs and a QR code for the LAN address, and registers the Omarchy web app launcher (`Super + Space`) on Omarchy desktops unless `--no-desktop` is passed |

### Exit code 10: reboot, then run again

The first run writes the kernel parameters and exits with code **10**. Reboot
the machine, then run `sudo bash install.sh` again (or your release's
`deploy/install.sh`).
It continues from step 4 and confirms the parameters are active. You do not
need to repeat the options: `--profile`, `--keep-iommu`, `--no-dream` and
`--no-lan` are remembered in the state file. Give an option again, or its
negation (`--no-keep-iommu`, `--dream`, `--lan`), to change it.

If the parameters are still missing after a reboot, the installer stops with
the running kernel command line instead of asking for another reboot. This
happens when another boot loader setting overrides them, or when the machine
booted an entry the installer did not update.

Every other step is idempotent and repeats cheaply on each run. A few steps
are one-shot: `packages`, `models` and `doctor` are skipped once done. Use
`--redo packages,models` to run them again.

### Options

| Option | Effect |
| --- | --- |
| `-n`, `--dry-run` | Prints every command and every file it would write, and changes nothing. Failed checks become warnings. |
| `-y`, `--yes` | Answers yes to prompts. |
| `--profile NAME` | Selects the engine profile for a new install: `standard` (default), `lean`, `turbo` or `max`. |
| `--keep-iommu` | Uses `iommu=pt` instead of `amd_iommu=off`, for passthrough setups. GPU performance is slightly lower. `--no-keep-iommu` undoes it. |
| `--no-dream` | Seeds `dream.enabled = false` and skips the about 114 GB Dream checkpoint and the smoke test. `--dream` undoes it. |
| `--no-lan` | Turns off the LAN fallback (`https://opentruffle.local:7443`) and mDNS. `--lan` undoes it. |
| `--public-url URL` | Sets `server.public_url`, the box's `https://` address (a reverse proxy, a Tailscale Funnel or `tailscale serve` name). Links in pushes and OAuth redirects then point there. When the address is reachable from the internet, remote MCP servers that support client ID metadata documents sign in without registering a client: the box serves `<URL>/api/oauth/client-metadata.json` to them without a sign-in. Private names (`.ts.net`, `.lan`, `.local`…) keep dynamic client registration unless you pass `--oauth-client-metadata on`. |
| `--oauth-client-metadata auto\|on\|off\|URL` | Controls the OAuth client metadata document. `auto` (the default) publishes it when `--public-url` looks reachable from the internet. `on` also publishes it on a `.ts.net` name; use it with Tailscale Funnel. `off` never publishes it. An `https://` URL publishes it at that address. The installer writes the choice to `/etc/opentruffle/core.env` as `OT_OAUTH_CLIENT_METADATA_URL`, which `opentruffle-core.service` reads. Restart core to apply a change. |
| `--version V` | Installs or updates to release V instead of the latest. |
| `--release-tarball F` | Installs from a local tarball. `F.minisig` must sit next to it. Use this for offline installs. |
| `--from-source` | Builds and installs directly from this local git checkout (via `scripts/assemble-release.sh`) instead of downloading a signed release. `--no-from-source` undoes it. |
| `--source-dir DIR` | Explicit path to the local git checkout (implies `--from-source`). |
| `--build-images` | With `--from-source` and no release manifest, rebuilds both engines and prepares the browser, sandbox and search images. A source install without this flag still prepares missing engine images. |
| `--no-desktop` | Skips registering the Omarchy desktop web app launcher at the end of install. `--desktop` undoes it. |
| `--pubkey KEY\|FILE` | Supplies the minisign public key, for installs from a git checkout. |
| `--force` | Continues even though preflight checks failed. This is unsupported. With `profile`, does not ask core: stops it for the switch and starts it again (see below). |

Options that take a value accept `--option value` and `--option=value`; a
missing value is a usage error.

Exit codes: 0 success, 1 failure, 2 usage error, 10 reboot required.

### Profiles

| Profile | Chat engine | Embeddings | Reranker |
| --- | --- | --- | --- |
| `standard` | llama.cpp Vulkan (`ot-llm-core`, port 7301), UD-Q6_K_XL core model | llama.cpp (`ot-llm-embed`, port 7302) | `ot-llm-rerank` (port 7307) |
| `lean` | llama.cpp Vulkan, UD-Q4_K_XL core model (36 GB instead of 52 GB) | llama.cpp | off |
| `turbo` | Gufo on ROCm (`ot-gufo`, port 7303), `qwen4-35b-a3b` | llama.cpp | `ot-llm-rerank` |
| `max` | Gufo on ROCm, `qwen3.8-flash-next` | llama.cpp | off (memory) |

Switch profiles later in **Settings → Models** (or with `ot profile set NAME`,
which asks core through its API). Core checks that the models are downloaded,
fit in memory and have loadable systemd units before stopping the current engine.
It remembers a successful switch and rolls back if the new engines fail to start.
The signed appliance installer pulls both engine images. For a desktop install,
see [Standard and Turbo setup](omarchy.md#install-standard-and-turbo-on-strix-halo).
`max` needs its own model files
(`ot models pull --profile max`).

From the shell, `sudo install.sh profile turbo` first pulls any missing
images and models while everything keeps running. Then:

- **Core running:** the installer asks core to switch through its local
  control socket (`/var/lib/opentruffle/run/control.sock`, `POST /profile`),
  so the switch is exactly the one Settings makes: the same checks and the
  same rollback, and core keeps running. The installer then starts or stops
  the reranker for the new profile and records the profile in
  `opentruffle.toml`. If the switch fails, core has rolled back, the command
  exits 1 with core's reason, and nothing else changes. When core has not
  answered after 30 minutes (`OT_CONTROL_PROFILE_TIMEOUT`), the installer
  watches `GET /status` for up to another 30 minutes
  (`OT_CONTROL_PROFILE_WAIT`) and then goes on as above; if the switch is
  still running then, it exits 1 without touching the reranker,
  `opentruffle.toml` or the profile record, and leaves the switch to core
  (`ot status` shows how it ended).
- **Core stopped:** the installer records the profile, rewrites the engine
  launch environment, stops the engines the new profile does not use (and
  waits for them, so two chat engines never share memory) and starts the new
  ones. Core stays stopped.
- **Core running but not answering on the socket** (for example a release
  from before the socket), or `--force`: core is stopped, the installer
  switches as above, and core is started again.

### The active profile

The profile in `opentruffle.toml` is only where an install starts. A switch in
Settings is persisted by core, which cannot write that root-owned file, so the
installer works out the profile the engines actually run, in this order:

1. The chat engine recorded in `/var/lib/opentruffle/engines/chat-engine`
   (written by the engine when it comes up healthy) and the launch
   environment it was started with (`OT_GUFO_MODEL` tells turbo from max, the
   core quant tells standard from lean).
2. `/var/lib/opentruffle/engines/profile`, which the installer writes whenever
   it sets a profile (install, `install.sh profile`, reset).
3. `profile` in `opentruffle.toml`.

Rerunning `install.sh`, updates, rollbacks and factory resets all follow
that profile, and the installer syncs `profile` in `opentruffle.toml` to it
when it sets one. Core writes `engines/profile` after every successful switch
and starts with the recorded profile, so a switch the installer made while
core was stopped is what core runs when it starts again.

### Reranker

The optional cross-encoder reranker (`Qwen3-Reranker-0.6B` Q8_0, about
640 MB) runs as `ot-llm-rerank` (`llama-server --reranking`, loopback port
7307) in the `standard` and `turbo` profiles. The installer downloads its model
in the models step: it resolves `ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF` to a
commit, downloads the file as `opentruffle` with resume into
`/var/lib/opentruffle/models/rerank/`, and keeps it only if its sha256 matches
the Hub's. Then it sets `[engines] rerank_url = "http://127.0.0.1:7307"` in
`opentruffle.toml`. In air-gap mode, or if the download fails, the install goes
on without it and memory retrieval falls back to RRF + MMR; rerun
`sudo install.sh --redo models` to try again.

Core's supervisor does not manage the reranker: the installer starts and stops
it with the profile (also after a switch it asked core to make), and
`opentruffle-engines.service` starts it at boot when the active profile uses
it. After a switch in Settings it follows the new profile at the next boot.

## What gets installed where

| Path | Contents |
| --- | --- |
| `/opt/opentruffle/releases/<v>/`, `current` | Server, CLI (`cli/ot.js`, which `/usr/local/bin/ot` runs with the bundled Node.js), PWA, app templates and `deploy/` for each release. `current` is a symlink. |
| `/opt/opentruffle/node` | Node.js runtime. It is a symlink to `node-v<version>`. |
| `/etc/opentruffle/opentruffle.toml` | Configuration. Restart core after editing it. |
| `/etc/opentruffle/vault.cred`, `vapid.cred` | Keys sealed with `systemd-creds` (TPM2 when available) |
| `/etc/opentruffle/tls/` | LAN CA and server certificate |
| `/var/lib/opentruffle/` | Data: database, models, adapters, backups and so on. Mode 0700, owned by `opentruffle`. |
| `/var/lib/opentruffle/evals/` | The Dream eval pack from the active release (about 50 MB); the trainer mounts it read-only. Updates and rollbacks install the pack of the release they switch to. |
| `/var/lib/opentruffle/run/control.sock` | Core's local control socket (mode 0600) for profile, air-gap, TLS and Dream operations |
| `~opentruffle/.config/containers/systemd/` | Quadlets: the engines `ot-llm-core`, `ot-llm-embed`, `ot-llm-rerank` and `ot-gufo`, the web search and browser containers `ot-searxng` and `ot-browser`, and the `ot-apps` network |
| `~opentruffle/.config/systemd/user/opentruffle-core.service` | Core, as a systemd user unit |
| `~opentruffle/.config/systemd/user/opentruffle-engines.service` | Starts the chat engine and the reranker at boot (see below) |
| `/etc/systemd/system/opentruffle-*.service` | Root helpers: air-gap, air-gap status, LAN mDNS, update, reset |
| `/etc/polkit-1/rules.d/50-opentruffle.rules` | Lets `opentruffle` start exactly those helpers |
| `/etc/opentruffle/installed-files` | What the installer installed, so an update can remove files a release dropped |
| `/var/cache/opentruffle/downloads/` | Release tarballs the installer downloads (root only) |

### Engine launch environment

Each engine Quadlet runs the command line in its launch environment,
`/var/lib/opentruffle/engines/<unit>.env`:

| Unit | Variables |
| --- | --- |
| `ot-llm-core` | `OT_ENGINE_ARGS` (the whole `llama-server` command line, including the Dream adapters), `OT_LORA_ARGS`, `OT_LORA_SCALES` |
| `ot-llm-embed` | `OT_ENGINE_ARGS` |
| `ot-gufo` | `OT_GUFO_MODEL`, `OT_GUFO_MODEL_PATH`, `OT_GUFO_MMPROJ`, `OT_GUFO_DRAFT_PATH`, `OT_GUFO_CONTEXT`, `OT_GUFO_HOST`, `OT_GUFO_PORT`, `OT_GUFO_SLOTS`, `OT_GUFO_LORA_ARGS`, `OT_LORA_SCALES`, `OT_GUFO_EXTRA_ARGS` |

Core's engine supervisor rewrites the file before every engine start, from
the profile, `models/manifest.json` (the first shard of the profile's quant)
and `[engines]` in `opentruffle.toml`. The installer writes the same file the
same way at install, on a profile switch from the shell, after an update
(releases can change engine flags) and after a factory reset. Edit
`opentruffle.toml`, not these files: core overwrites them.

The packaged defaults in `~opentruffle/.config/opentruffle/engines/*.env`
load first, so an engine still starts with the default command line (standard
profile) when no launch environment exists. Each release replaces them.
`ot-llm-rerank` runs its packaged `llama-rerank.env` only.

`ot-llm-embed` starts at boot in every profile. The chat engine, `ot-llm-core`
or `ot-gufo`, records itself in `/var/lib/opentruffle/engines/chat-engine`
each time it comes up healthy, whoever started it, and
`opentruffle-engines.service` starts the recorded one at boot, plus
`ot-llm-rerank` when the active profile uses it. After a profile switch from
Settings, the next boot therefore starts the right engines.

## Verify Dream locally

On a desktop install, run these commands as the account that owns the running server. On an
appliance, prefix each with `sudo -u opentruffle`. The service account can use the Unix socket in
`<data>/run/control.sock` without an API key. Network access still requires authentication.

```sh
ot dream status --local --json
ot dream run-now --local
ot dream status --local
```

A start acknowledges the request. Check the dated entry in history for the outcome. To stop a
night early and restore the engines, run `ot dream wake --local`. A skipped entry means the
scheduler or manual start worked and the model stayed unchanged. The summary
shows how many lessons and scored tokens were available when the training minimum was missed.
The service journal records `dream: night started` with `trigger` set to `manual` or `scheduled`.
Use `ot dream status --local` for overnight monitoring. Polling with an API key resets the
45-minute idle timer. A foreground web app also counts as activity. After a wake, another
full idle interval is required before training can resume.

To exercise the hardware with synthetic data, run `ot dream doctor --local --json`. This test
temporarily stops chat and embeddings. It uses the running core's exclusive engine lock when the
control socket supports it. An older core that lacks the route needs to be updated. Before
core starts, the installer can run a standalone check. Concurrent standalone checks share
a lock in `<data>/run/dream-doctor.sqlite`, separate from the personal database. The
trainer and the live adapter check have a 45-minute inactivity limit. If an engine fails to
return, the check fails and core keeps a recovery marker. Core retries failed starts on its
regular ticks with a delay that grows to at most 15 minutes. After a reboot it checks the
whole set again. If an old trainer could still be using GPU memory, recovery waits for cleanup.

For a pass, check that `ok` is true, `skipped` is absent or false, and either `report.served` or
`serve_check.ok` is true. A container without llama-server relies on the latter. Verify ordinary
chat and embedding requests afterward. A smoke test creates no entry in Dream history and earns
no credit toward the seven training nights. Keep the full JSON private as it can include
summaries, paths and model output.

### Verify an unattended window

For a hardware acceptance run, start core with `OT_DREAM_VERIFY_SKIPS=1` in its environment.
The default is off. This option adds no timer and leaves the configured window, training
minimums, review policy and promotion gate intact.

If an idle, scheduled run has too few lessons, scored tokens or held-out items, core can
use the same window to train and serve a **synthetic** adapter. It needs at least 55 minutes
left, allows 45 minutes for the check and reserves ten minutes for recovery. A user returning
or issuing `ot dream wake --local` interrupts the check. Hardware verification runs at most
once per local night and stays off for manual starts, review mode and insights-only mode.
Eligible personal training always takes priority.

The personal history entry remains skipped. Check the service journal for
`dream: scheduled smoke test finished` with `ok` true and `interrupted` false. The diagnostic
leaves the current adapter and learning mode unchanged. Count a hardware night only after
ordinary chat and embeddings work again in the morning. Turn the option off after testing.

On the desktop, inspect the events without authenticating to the web API.

```sh
journalctl --user -u opentruffle-local.service -o cat --since yesterday \
  --grep 'dream: (night started|night finished|scheduled smoke test)'
ot dream status --local
```

## Remote access

### Tailscale (recommended)

The appliance installer installs Tailscale and makes `opentruffle` its operator.
On a Linux desktop, [set up Tailscale access](omarchy.md#use-it-from-your-phone)
with `./install.sh tailscale` or include `--tailscale-operator` when installing. Then
you sign in from onboarding or Settings → Remote access (or with
`tailscale up`). Core publishes itself with `tailscale serve`, which gives
HTTPS on your tailnet with a valid certificate, so the PWA can be installed
and receive push notifications. A sign-in that finishes after the switch was
turned on is picked up by the status poll and by a reconcile every 30
seconds (and at boot), which puts `serve` in place; an existing `serve`
configuration that already proxies to core is left alone. Core refuses to
replace a different root handler or enable remote access through Funnel on
port 443. Turning the switch off removes only the matching HTTPS root.
`ot remote on` and `ot remote status` do the same from the shell.

### LAN fallback

Without Tailscale, the PWA is served at `https://opentruffle.local:7443`.
Avahi advertises that name. `opentruffle-lan-mdns.service` follows address
changes and reissues the server certificate for the new addresses.

The certificate comes from a local CA that the installer creates. The CA is
name-constrained: it can only sign `.local` names, `localhost` and private
IPv4 addresses, so trusting it cannot expose your other sites.

To set it up on a device:

1. Copy `/etc/opentruffle/tls/ca.crt` from the box, or download it from
   Settings → Remote access on a device that is already signed in. That page
   shows the CA's SHA-256 fingerprint, and `ot status` on the box prints it
   without a sign-in; compare the two before you trust the file.
2. Trust it on the device. On iOS: Settings → General → About → Certificate
   Trust Settings.
3. Open the URL.

For the CLI on another computer, `ot connect opentruffle.local
--ca-fingerprint <sha256>` (or `ot login https://opentruffle.local:7443
--ca-fingerprint <sha256>`) fetches the CA, keeps it only when its
fingerprint matches, and signs in. `--fetch-ca` instead shows the fingerprint
and asks you to confirm it.

The server certificate is valid for 825 days, which is Apple's limit. It
names `opentruffle.local`, the host's own `.local` name and every LAN
address. It is reissued within a minute of a change to the machine's LAN
addresses, and you can renew it with `sudo install.sh lan-cert`. Core serves
the new certificate without a restart: `opentruffle-lan-mdns.service` asks it
to reload over the control socket (`POST /tls/reload`), and core also checks
the files every 30 seconds, so a missed request only delays the switch. A
certificate core cannot load is refused and the previous one stays in use.

## Air-gap mode

```sh
sudo install.sh airgap on       # or the toggle in Settings → Privacy
install.sh airgap status        # {"loaded":true,"packets":..,"bytes":..}
sudo install.sh airgap verify   # tries an outbound connection as opentruffle
sudo install.sh airgap off
```

Air-gap mode loads the `inet opentruffle_airgap` nftables table. It drops
every packet the `opentruffle` UID sends to anything other than these
destinations:

- loopback
- RFC 1918 private ranges
- link-local addresses
- IPv6 ULA addresses

DNS (ports 53 and 853) and Tailscale's address range and interfaces are
dropped for that UID before those exceptions apply, so a lookup through the
local resolver or a route through the tailnet does not get around the rule.

Rootless Podman runs under that UID, so the engines and app containers are
covered too. The rule survives reboots: the `/var/lib/opentruffle/airgap.on`
marker and `opentruffle-airgap.service` restore it.

What air-gap mode does not do:

- **It does not cut the box off from your local network.** Private and
  link-local addresses stay reachable on purpose (the PWA, Home Assistant, a
  LAN ntfy server, WLED). A device on your LAN that forwards traffic, such as
  a proxy, is therefore still reachable.
- **It covers the `opentruffle` user only.** Processes of root and of other
  users, such as the operating system's own package updates and time
  synchronisation, are not opentruffle's and are not filtered.
- **Flushing the whole nftables ruleset removes the table** (`nft flush
  ruleset`, which restarting `nftables.service` does on distributions whose
  configuration starts with that line), while `opentruffle-airgap.service`
  still reports active. `install.sh airgap status` and the Verify panel read
  the loaded rules, so they show it;
  `sudo systemctl restart opentruffle-airgap.service` loads the table again.
  This is read from the unit file and has not been tried on a real box.

[privacy.md](privacy.md) lists every outbound connection the software can
make and whether air-gap mode stops it.

The marker is the single source of truth for air-gap mode. The Settings
toggle and the shell commands both set or remove it and load or unload the
rules. Core reads the marker when it starts. When core is running,
`install.sh airgap on|off` then tells it over its control socket
(`POST /airgap` with `sync_only`), and core brings Settings and the features
air-gap turns off in line without a restart. A core that does not answer on
the socket is restarted instead.

The drop counter feeds the Verify panel through
`/run/opentruffle-airgap/status.json`. Tailscale is taken down while air-gap
is on.

## Updates

Core checks GitHub Releases once a day when **Check for updates** is on
(Settings → Privacy → Internet; off by default, never in air-gap mode).
**Check now** in Settings → System (or `ot update check`) asks right away,
even with daily checks off. When a newer release exists, core downloads it
into `/var/lib/opentruffle/updates/<v>/` in the background, with a
"Downloading" Home card and a notification, and announces it again when it is
staged. **Install and restart** (or **Download and install**, which downloads
first, or `ot update apply`) starts `opentruffle-update.service` (polkit
permits this). The service runs `install.sh update --apply-staged`.
`ot update status` shows what the last check found, the download and the last
update's outcome; Settings → System shows the same.

The update then proceeds as follows:

1. Copies the download (read as `opentruffle`, which owns it) to a root-only
   directory and verifies the minisign signature there. A bad signature
   changes nothing.
2. Backs up the database with `VACUUM INTO` (`backups/pre-update-*.sqlite.zst`).
3. Keeps every release image (Gufo included) tagged `:previous`.
4. Runs the **new** release's installer, which pulls all its images by
   digest, installs its Node.js, switches `current`, installs its units, pins
   its Dream trainer image (`[dream] trainer_image`) and rewrites the engine
   launch environment for the active profile. It does not change which chat
   engine starts at boot.
5. Restarts the engines whose image or unit definitions changed, with
   `try-restart`: only engines that run are restarted, so an update never
   starts an engine (for example `ot-llm-core` while `ot-gufo` serves turbo).
   Then it restarts core.
6. Waits up to 5 minutes for core to answer `/api/auth/status`.
7. Runs `ot dream doctor` (the Dream smoke test) when the active profile is
   standard or lean and Dream is on. A failure does not fail the update: Dream
   switches to insights-only mode.

If any step before the health check fails, it rolls back: it restores the
release symlink, Node.js, the images and the database, and the previous
release's installer puts back its units, trainer image pin and launch
environment. Then it restarts. The result is in
`updates/last-result.json`:
`{"ok", "from", "to", "error", "dream_doctor": "passed"|"failed"|"skipped"|null, "finished_at"}`,
which Settings → System and `ot update status` show as the last update (or
the rollback).

From the shell:

```sh
sudo install.sh update --check
sudo install.sh update                 # latest
sudo install.sh update --version 1.4.2
```

Releases come from `[updates] repo` in `opentruffle.toml`, which the install
recorded (the built-in default when the key is absent is
`cgaspart/opentruffle`). Setting `OT_GITHUB_REPO` for one command overrides
it, and `install.sh update` records the override in the file.

**Updates only move forward on their own.** The update check offers a release
only when its version is higher than the installed one, and the update service
refuses a staged release that is not newer (every release ever signed still
verifies, so the signature alone would not stop an old one from being offered
again). Going back to an older release is a deliberate act by root:
`sudo install.sh update --version <v>`.

## Backups

Core takes a nightly backup at 03:30 into `/var/lib/opentruffle/backups/`. It
keeps 7 of each:

- `opentruffle-<date>.sqlite.zst`, a consistent `VACUUM INTO` snapshot
- `opentruffle-<date>.extras.tar.zst`, containing adapters and the vault

`sudo install.sh backup` takes one now. Models are not backed up because they
can be downloaded again.

Know what these backups are before you rely on them:

- **They are not encrypted.** The snapshot is a plain SQLite database
  (compressed) holding your conversations, memory and the hashes of your
  passphrase, recovery codes and API keys. It is protected only by the
  permissions of the data directory (mode 0700, owned by `opentruffle`). The
  vault file inside the extras archive stays encrypted with the vault key,
  which is not in the backup.
- **They are on the same disk as the data.** A backup protects against a bad
  update or a mistake, not against losing the disk. Copy
  `/var/lib/opentruffle/backups/` to another machine yourself if you need
  that, and treat the copy as sensitive.
- **They do not contain everything.** Attachments and recordings (the blob
  store), browser profiles, installed apps' data and self-authored tools are
  not in a backup. **Data export** in Settings → Privacy produces an archive
  that includes the attachments.

### Restore

`ot restore` puts a backup back:

```sh
ot restore --list                   # the backups on the box, newest first
ot restore latest                   # the newest nightly or manual backup
ot restore 2026-12-01               # by date
ot restore 2026-12-01 --extras      # also adapters/ and vault/ from the .extras.tar.zst
sudo ot restore /path/to/opentruffle-2026-12-01.sqlite.zst   # a file: always on the box
```

It asks for confirmation (`-y` skips it). When core is reachable and the CLI
is signed in (with the `admin` scope, which `ot login` gives by default), the
restore goes through core and works from any computer: core decompresses the
backup, checks that it is an intact database, stages it and restarts; the
restarted core swaps it in before it opens the database. `ot restore` reports
success only once the restarted core confirms it applied that backup.

When core is down, or with `--local`, `--no-start` or a file path, it runs on
the box as root or as `opentruffle`: it stops core, puts the snapshot in
place and starts core again (`--no-start` leaves it stopped).

Either way the current database is kept as
`db/opentruffle.sqlite.pre-restore-<timestamp>` (with its WAL). Changes made
after the backup are set aside in that `pre-restore` file, not lost. These
files are full copies of the database, credential hashes included, and
nothing prunes them: delete the ones you no longer need.

A backup holds the sign-in state of the day it was taken, so know what a
restore does to it:

- **Through core, revocations are kept.** A device that was signed out or
  removed since the backup stays out, a revoked API key or passkey stays
  revoked, and a browser whose push subscription was removed gets no
  notifications. A session, key, passkey or subscription from the backup
  survives only if the live database still has it.
- **The passphrase and the recovery codes go back to what they were at the
  time of the backup.** If you changed the passphrase because it leaked,
  restoring an older backup makes the old one valid again, and recovery codes
  used since then work again. Change the passphrase and generate new recovery
  codes after such a restore.
- **A restore on the box** (`--local`, `--no-start`, a file path, core down,
  or the commands below) and the database rollback of a failed update put the
  database back exactly as it was, without the first step. Afterwards, in
  Settings → Account, remove the devices and revoke the keys you had removed
  or revoked since that backup.

Without the CLI, the same by hand:

```sh
sudo systemctl --user -M opentruffle@ stop opentruffle-core
sudo -u opentruffle sh -c 'zstd -dc /var/lib/opentruffle/backups/opentruffle-2026-12-01.sqlite.zst > /var/lib/opentruffle/db/opentruffle.sqlite && rm -f /var/lib/opentruffle/db/opentruffle.sqlite-wal /var/lib/opentruffle/db/opentruffle.sqlite-shm'
sudo systemctl --user -M opentruffle@ start opentruffle-core
```

## Factory reset

Settings → System → Factory reset, or:

```sh
sudo install.sh reset --mode keep-models   # wipe data, keep downloaded models
sudo install.sh reset --mode all           # also delete the models
```

A reset stops every unit and removes app containers. It wipes
`/var/lib/opentruffle`, keeping models in `keep-models` mode and the install
state in both modes. It regenerates the vault key and restarts core into
onboarding.

A reset keeps the configuration file, the TLS material, the releases and the
images. With `keep-models`, the active profile's engines (also one chosen in
Settings) come back with a fresh launch environment. After `--mode all`, no chat engine is started (also not
at boot) until `sudo /opt/opentruffle/current/deploy/install.sh` downloads the
models again.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Install stops with exit code 10 | Reboot and rerun. Check `cat /proc/cmdline` for `ttm.pages_limit=29360128`. |
| Parameters still not active after the reboot | Look for `iommu=`, `amd_iommu=` or `amdgpu.gttsize=` in `/etc/default/grub` and `/etc/default/grub.d/` (Ubuntu), `sudo grubby --info=DEFAULT` (Fedora), or `omarchy-boot-cmdline get opentruffle`, `/etc/limine-entry-tool.d/`, and `/etc/cmdline.d/` (Omarchy/Arch), then rerun. |
| `preflight`: Ubuntu 24.04 not supported | `sudo do-release-upgrade` to 26.04, then rerun. |
| `preflight`: kernel too old | Ubuntu: `sudo apt install linux-generic-hwe-26.04`. Fedora: `sudo dnf upgrade --refresh kernel`. Omarchy: `omarchy update`. |
| `preflight`: firmware 20251125 | Upgrade linux-firmware, or downgrade it if no newer version exists. That release hangs the GPU. |
| `preflight`: UMA carve-out too large | Lower the BIOS UMA frame buffer to 512 MB. |
| Engines do not start | `sudo systemctl --user -M opentruffle@ status ot-llm-core` and `journalctl --user -M opentruffle@ -u ot-llm-core`. The command line is in `/var/lib/opentruffle/engines/ot-llm-core.env`. |
| Wrong chat engine after a reboot | `cat /var/lib/opentruffle/engines/chat-engine` and `sudo install.sh status` (shows the active profile). Switch the profile in Settings, or rerun `install.sh` (it keeps the active profile). |
| Dream says "eval pack is missing or damaged" | The trainer cannot score a candidate without it. `sudo install.sh --redo evals` reinstalls the pack of the active release (and the next run of the doctor step repeats the smoke test). |
| No reranker | `ls /var/lib/opentruffle/models/rerank/`, `grep rerank_url /etc/opentruffle/opentruffle.toml`; download it with `sudo install.sh --redo models`. It does not run in `lean` and `max`. |
| `ot doctor` left no KV + compute measurement | The core context stays at 524288. Run `ot doctor` and check `/var/lib/opentruffle/engines/benchmark.json`. |
| Quadlet errors | `sudo -u opentruffle /usr/libexec/podman/quadlet -dryrun -user` (or `/usr/lib/podman/quadlet` on Omarchy/Arch) |
| Core is unhealthy | `journalctl --user -M opentruffle@ -u opentruffle-core -n 200`, then `ot doctor` |
| A step failed midway | Fix the cause and rerun `install.sh`. It resumes. Add `-v` for debug output. |
| See everything without changing anything | `sudo bash install.sh --dry-run` |
| LAN address shows a certificate warning | Check that the device trusts the CA (compare its fingerprint with `ot status`). After an address change, `journalctl -u opentruffle-lan-mdns` shows the reissue; `sudo install.sh lan-cert` renews by hand. |
| Videos are never captioned, or dictation from an iPhone fails | Core extracts video keyframes and audio, and decodes the MP4/AAC audio that older iOS Safari records for dictation and voice input, with `ffmpeg`, which the installer does not install: `omarchy pkg add ffmpeg` on Omarchy, `sudo pacman -S ffmpeg` on Arch, `sudo apt install ffmpeg` on Ubuntu, or `ffmpeg` from RPM Fusion on Fedora (Fedora's own `ffmpeg-free` cannot decode H.264 video). Core looks for it on each use, so no restart is needed. |
| Low disk space warning | Settings → System → Storage and `ot doctor` warn under 50 GiB free in `/var/lib/opentruffle` and fail under 5 GiB. Remove unused models or old exports. |

## For developers

`deploy/test/run.sh` runs the deploy checks:

| Command | What it runs |
| --- | --- |
| `lint` | shellcheck |
| `bats [ubuntu\|fedora\|arch]` | The bats suite, in Ubuntu 26.04, Fedora 44, and Arch Linux containers |
| `dry-run [ubuntu\|fedora\|arch]` | `install.sh --dry-run` on stock images, and proves nothing on disk changed |
| `flags` | Runs the inference supervisor's launch environment and the installer's (`deploy/lib/engines.sh`) through the Quadlet `Exec=` lines and `ot-gufo-serve`, and checks them against each other and `packages/shared/src/config.ts` |

CI runs all of these through `.github/workflows/images.yml`, which also builds
the engine images. `.github/workflows/release.yml` builds, pins and signs
releases.

`pnpm test:hw` is the one test tier that needs the installed box. It runs `deploy/test/hw.sh`: the
engine contract suite against the running engines; `ot doctor` (benchmark, memory, tool-call
canary) into a scratch directory; the new prefill and decode rates against the installer's
baseline (`engines/benchmark.json`; it fails when they are more than `OT_HW_PERF_TOLERANCE`
percent slower, default 10); the LoRA hot-swap of every adapter llama-server loaded
(`POST /lora-adapters`, each read back and served, scales restored), and the Dream smoke test.
With no existing adapters the smoke test provides the live LoRA check. It trains five steps at
8,192 tokens, verifies the GGUF conversion and a live answer under the adapter, then requires
a text reply and a nonzero embedding from the restored engines. A skipped doctor cannot pass
this check. The suite writes `dream-check.json` beside its scratch reports, without prompts,
answers or local paths. `OT_HW_DREAM=0` explicitly omits this test. See the
[measured results and desktop command](benchmarks.md#measured).

The other test tiers (`pnpm test`, `pnpm test:e2e`, `pnpm test:containers`, `pnpm test:real`),
running the project on a laptop, and what `.github/workflows/ci.yml` runs are described in
[development.md](development.md).
