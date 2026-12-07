# Installing and operating opentruffle

opentruffle runs on one AMD Strix Halo machine (Ryzen AI MAX+ 395 with 128 GB of
unified memory). `install.sh` turns a fresh Ubuntu 26.04 or Fedora 44
installation into the appliance. It is safe to run again at any time: it
checks what is done, resumes where it stopped, and changes only what differs.

## Requirements

| What | Minimum | Checked by |
| --- | --- | --- |
| CPU | AMD Ryzen AI MAX (Strix Halo), x86_64 | `preflight` (warns on other CPUs, fails on other architectures) |
| Memory | 128 GB (120 GiB usable) | `preflight` |
| OS | Ubuntu 26.04 LTS (primary) or Fedora 44 | `preflight` |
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

Run the checks without changing anything:

```sh
curl -fsSLO https://github.com/opentruffle/opentruffle/releases/latest/download/install.sh
sudo bash install.sh preflight
```

## Install

```sh
curl -fsSLO https://github.com/opentruffle/opentruffle/releases/latest/download/install.sh
sudo bash install.sh
```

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
| 2 | packages | Podman, passt, avahi, nftables, minisign, Mesa Vulkan, Tailscale (pinned) |
| 3 | user | Creates the `opentruffle` system user, sets up subuid/subgid, adds it to `render`/`video` and enables linger. Creates `/var/lib/opentruffle` (mode 0700). |
| 4 | kernel | Sets `amd_iommu=off ttm.pages_limit=29360128`. Ubuntu gets a GRUB drop-in; Fedora uses `grubby`. |
| 5 | power | Selects the performance power profile when `powerprofilesctl` is available |
| 6 | runtime | Installs the release (`/opt/opentruffle/current`), Node.js 26 (verified by sha256), and `/usr/local/bin/ot` |
| 7 | config | Writes `/etc/opentruffle/opentruffle.toml`, creates the vault and VAPID keys with `systemd-creds`, and sets up the LAN CA and certificate |
| 8 | images | Pulls the engine and tool images by digest into the service user's rootless Podman |
| 9 | models | Runs `ot models pull` for the profile. It resumes and verifies sha256. |
| 10 | units | Installs the Quadlets, the systemd user and root units, the polkit rule and the Avahi service |
| 11 | start | Starts the engines and core, enables Tailscale with `opentruffle` as operator, and enables mDNS |
| 12 | doctor | Runs `ot doctor`, plus `ot dream doctor` (the Dream smoke test) |
| 13 | finish | Prints the onboarding URLs and a QR code for the LAN address |

### Exit code 10: reboot, then run again

The first run writes the kernel parameters and exits with code **10**. Reboot
the machine, then run `sudo bash /opt/opentruffle/current/deploy/install.sh`.
It continues from step 4 and confirms the parameters are active.

Every other step is idempotent and repeats cheaply on each run. A few steps
are one-shot: `packages`, `models` and `doctor` are skipped once done. Use
`--redo packages,models` to run them again.

### Options

| Option | Effect |
| --- | --- |
| `-n`, `--dry-run` | Prints every command and every file it would write, and changes nothing. Failed checks become warnings. |
| `-y`, `--yes` | Answers yes to prompts. |
| `--profile NAME` | Selects the engine profile for a new install: `standard` (default), `lean`, `turbo` or `max`. |
| `--keep-iommu` | Uses `iommu=pt` instead of `amd_iommu=off`, for passthrough setups. GPU performance is slightly lower. |
| `--no-dream` | Seeds `dream.enabled = false` and skips the about 114 GB Dream checkpoint and the smoke test. |
| `--no-lan` | Turns off the LAN fallback (`https://opentruffle.local:7443`) and mDNS. |
| `--version V` | Installs or updates to release V instead of the latest. |
| `--release-tarball F` | Installs from a local tarball. `F.minisig` must sit next to it. Use this for offline installs. |
| `--pubkey KEY\|FILE` | Supplies the minisign public key, for installs from a git checkout. |
| `--force` | Continues even though preflight checks failed. This is unsupported. |

Exit codes: 0 success, 1 failure, 2 usage error, 10 reboot required.

### Profiles

| Profile | Chat engine | Embeddings |
| --- | --- | --- |
| `standard` | llama.cpp Vulkan (`ot-llm-core`, port 7301), UD-Q6_K_XL core model | llama.cpp (`ot-llm-embed`, port 7302) |
| `lean` | llama.cpp Vulkan, UD-Q4_K_XL core model (36 GB instead of 52 GB) | llama.cpp |
| `turbo` | Gufo on ROCm (`ot-gufo`, port 7303), `qwen4-35b-a3b` | llama.cpp |
| `max` | Gufo on ROCm, `qwen3.8-flash-next` | llama.cpp |

Switch profiles later with `sudo install.sh profile turbo` or from Settings.
A switch pulls any missing images and models, updates the engine markers and
restarts the engines.

## What gets installed where

| Path | Contents |
| --- | --- |
| `/opt/opentruffle/releases/<v>/`, `current` | Server, CLI, PWA and `deploy/` for each release. `current` is a symlink. |
| `/opt/opentruffle/node` | Node.js runtime. It is a symlink to `node-v<version>`. |
| `/etc/opentruffle/opentruffle.toml` | Configuration. Restart core after editing it. |
| `/etc/opentruffle/vault.cred`, `vapid.cred` | Keys sealed with `systemd-creds` (TPM2 when available) |
| `/etc/opentruffle/tls/` | LAN CA and server certificate |
| `/var/lib/opentruffle/` | Data: database, models, adapters, backups and so on. Mode 0700, owned by `opentruffle`. |
| `~opentruffle/.config/containers/systemd/` | Quadlets: `ot-llm-core`, `ot-llm-embed`, `ot-gufo` and the `ot-apps` network |
| `~opentruffle/.config/systemd/user/opentruffle-core.service` | Core, as a systemd user unit |
| `/etc/systemd/system/opentruffle-*.service` | Root helpers: air-gap, air-gap status, LAN mDNS, update, reset |
| `/etc/polkit-1/rules.d/50-opentruffle.rules` | Lets `opentruffle` start exactly those helpers |

### Engine overrides

The packaged engine settings live in
`~opentruffle/.config/opentruffle/engines/*.env`, and each release replaces
them. Changes at run time go in `/var/lib/opentruffle/engines/<unit>.env`,
which loads afterwards and wins. Examples are `OT_CORE_MODEL`, `OT_CORE_CTX`,
`OT_LORA_ARGS` and `OT_GUFO_MODEL`. The installer writes the model paths there
from `models/manifest.json`. The core supervisor writes the LoRA adapter
arguments there.

Marker files in the same directory decide which engines start at boot:

- `ot-llm-core.disabled` stops the llama.cpp core engine. The turbo and max
  profiles create it.
- `ot-gufo.enabled` starts Gufo.

## Remote access

### Tailscale (recommended)

The installer installs Tailscale and makes `opentruffle` its operator. Then
you sign in from onboarding (or with `tailscale up`). Core publishes itself
with `tailscale serve`, which gives HTTPS on your tailnet with a valid
certificate, so the PWA can be installed and receive push notifications.

### LAN fallback

Without Tailscale, the PWA is served at `https://opentruffle.local:7443`.
Avahi advertises that name (`opentruffle-lan-mdns.service` follows address
changes).

The certificate comes from a local CA that the installer creates. The CA is
name-constrained: it can only sign `.local` names, `localhost` and private
IPv4 addresses, so trusting it cannot expose your other sites.

To set it up on a device:

1. Download `ca.crt` from onboarding, or copy `/etc/opentruffle/tls/ca.crt`.
2. Trust it on the device. On iOS: Settings → General → About → Certificate
   Trust Settings.
3. Open the URL.

The server certificate is valid for 825 days, which is Apple's limit. It is
renewed whenever the machine's LAN addresses change, and you can renew it with
`sudo install.sh lan-cert`.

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

Rootless Podman runs under that UID, so the engines and app containers are
covered too. The rule survives reboots: the `/var/lib/opentruffle/airgap.on`
marker and `opentruffle-airgap.service` restore it.

The drop counter feeds the Verify panel through
`/run/opentruffle-airgap/status.json`. Tailscale is taken down while air-gap
is on.

## Updates

Core checks GitHub Releases daily and shows **Update available**. When you
choose Apply, core downloads the release into
`/var/lib/opentruffle/updates/<v>/` and starts `opentruffle-update.service`
(polkit permits this). The service runs `install.sh update --apply-staged`.

The update then proceeds as follows:

1. Verifies the minisign signature. A bad signature changes nothing.
2. Backs up the database with `VACUUM INTO` (`backups/pre-update-*.sqlite.zst`).
3. Pulls the new images by digest and keeps the old ones tagged `:previous`.
4. Switches `current` and installs the new units.
5. Restarts the engines whose image changed, then restarts core.
6. Waits up to 5 minutes for core to answer `/api/auth/status`.

If any step fails, it rolls back: it restores the release symlink, the units,
the images and the database, then restarts, and records the result in
`updates/last-result.json`.

From the shell:

```sh
sudo install.sh update --check
sudo install.sh update                 # latest
sudo install.sh update --version 1.4.2
```

## Backups

Core takes a nightly backup at 03:30 into `/var/lib/opentruffle/backups/`. It
keeps 7 of each:

- `opentruffle-<date>.sqlite.zst`, a consistent `VACUUM INTO` snapshot
- `opentruffle-<date>.extras.tar.zst`, containing adapters and the vault

`sudo install.sh backup` takes one now. Models are not backed up because they
can be downloaded again.

To restore, stop core, then replace the database and start core again:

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
images. After `--mode all`, the engines stay stopped until
`sudo /opt/opentruffle/current/deploy/install.sh` downloads the models again.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Install stops with exit code 10 | Reboot and rerun. Check `cat /proc/cmdline` for `ttm.pages_limit=29360128`. |
| `preflight`: kernel too old | Ubuntu: `sudo apt install linux-generic-hwe-26.04`. Fedora: `sudo dnf upgrade --refresh kernel`. |
| `preflight`: firmware 20251125 | Upgrade linux-firmware, or downgrade it if no newer version exists. That release hangs the GPU. |
| `preflight`: UMA carve-out too large | Lower the BIOS UMA frame buffer to 512 MB. |
| Engines do not start | `sudo systemctl --user -M opentruffle@ status ot-llm-core` and `journalctl --user -M opentruffle@ -u ot-llm-core` |
| Quadlet errors | `sudo -u opentruffle /usr/libexec/podman/quadlet -dryrun -user` |
| Core is unhealthy | `journalctl --user -M opentruffle@ -u opentruffle-core -n 200`, then `ot doctor` |
| A step failed midway | Fix the cause and rerun `install.sh`. It resumes. Add `-v` for debug output. |
| See everything without changing anything | `sudo bash install.sh --dry-run` |

## For developers

`deploy/test/run.sh` runs the deploy checks:

| Command | What it runs |
| --- | --- |
| `lint` | shellcheck |
| `bats [ubuntu\|fedora]` | The bats suite, in Ubuntu 26.04 and Fedora 44 containers |
| `dry-run [ubuntu\|fedora]` | `install.sh --dry-run` on stock images, and proves nothing on disk changed |
| `flags` | Checks that the Quadlet and engine env flags match `packages/shared/src/config.ts` |

CI runs all of these through `.github/workflows/images.yml`, which also builds
the engine images. `.github/workflows/release.yml` builds, pins and signs
releases.
