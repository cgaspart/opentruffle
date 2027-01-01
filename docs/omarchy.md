# Installing opentruffle on Omarchy

[Omarchy](https://omarchy.org/) (Arch Linux + Hyprland + Limine/systemd-boot + UFW + Podman + `mise`) is a supported platform for opentruffle — both as an instant desktop install on any Omarchy machine and as a full dedicated appliance on AMD Strix Halo hardware.

## Quick desktop install (recommended first step)

Works on **any** Omarchy machine with no reboot, no root password, and no 114 GB model download:

```sh
git clone https://github.com/cgaspart/opentruffle.git
cd opentruffle
./install.sh
```

What `./install.sh` does:

1. Detects Omarchy's `mise` Node.js (installing it via `omarchy install dev-env node` if missing) and runs the pinned `pnpm@10.34.9` via `mise x` (no `corepack` required on Node 26).
2. Installs dependencies and builds the server, CLI, and PWA.
3. Writes `~/.config/opentruffle/opentruffle.toml` (data in `~/.local/share/opentruffle`, bound to loopback `127.0.0.1:7300` and opened at `http://localhost:7300` so browser passkeys work).
4. Installs the `ot` CLI shim at `~/.local/bin/ot`.
5. Installs and starts `opentruffle-local.service` under your systemd user manager.
6. Downloads the voice models (about 1 GB, for dictation, meeting transcription and speech) with `ot models pull --only stt,vad,tts`. Skip with `--no-voice`.
7. Sets up web search and the browser as rootless Podman containers (`ot-searxng`, `ot-browser`), loopback-only. The first run builds the browser image, which takes a few minutes. Skip with `--no-web`.
8. Installs the opentruffle icon and registers an **Omarchy Web App** (`omarchy-webapp-install`) pointed at `http://localhost:7300` so you can launch it from `Super + Space` → **opentruffle**.
9. On desktops with systemd-managed engines and a supported profile, sets up Dream as described below. Use `--no-dream` to skip this step.

### Connect a real local model

By default, `./install.sh` bundles `mock-llm` so you can test the full server, memory, map, CLI, and UI immediately. Point it at any local OpenAI-compatible server (`llama-server`, `omarchy models`, etc.) at install time or later:

```sh
./install.sh --engine-url http://127.0.0.1:8080 --embed-url http://127.0.0.1:8081 --skip-build
```

### Install Standard and Turbo on Strix Halo

On a 128 GB Strix Halo Linux desktop, use a regular account with access to
`/dev/kfd` and `/dev/dri`, systemd user services and rootless Podman 5 or later.
For a fresh install, run the following command.

```sh
./install.sh --managed-engines
```

Allow about 54 GB for the Q6 weights, vision projector, DFlash2 draft model and
embeddings, plus space for images and caches. The installer reuses local images
or builds the missing ones. It registers llama.cpp on loopback ports 7301 and
7302 and Gufo on 7303. Standard starts by default. Switch in **Settings → Models**
or use `ot profile turbo --wait` after signing in. The supervisor starts just the
selected chat engine and embeddings on the next boot.

**Repair an existing managed desktop** by rerunning `./install.sh` from the updated
checkout. It keeps existing weights and custom Quadlets, restores missing units
and checks that systemd can load them. Use `--managed-engines` to also fetch
missing model files for the selected profile, including DFlash2 for Standard or
Turbo. A desktop using the bundled mock or an external server stays on that
backend unless you explicitly replace its configuration with
`./install.sh --managed-engines --reconfigure`. Back up custom settings first.

This option manages inference only. The desktop retains its usual development
settings. Use the [appliance installer](install.md) for a dedicated service
account, sealed credentials, isolated app execution and system firewall rules.

### Keep a supervised desktop ready for Dream

An external server manages its own GPU memory. The default desktop installer sets
`engines.supervisor = "none"`, so Dream can collect insights but cannot stop that server to train.
For training, use a provisioned Strix Halo desktop or the [appliance installer](install.md).

On a desktop already equipped with the OpenTruffle user Quadlets, check that `ot-llm-core`
and `ot-llm-embed` use the desktop's data directory, including its launch environment files
and adapter mount. The server configuration needs `supervisor = "systemd"` under `[engines]`,
the matching chat and embedding URLs, and the correct trainer image and BF16 checkpoint under
`[dream]`. Keep the verified eval pack in the data directory. After changing the supervisor,
rerun the desktop installer to provision the engines.

Run `./install.sh --dry-run` to inspect a reinstall. With the existing configuration, the
desktop service should have no dependency on the bundled mock or a specific chat engine.
During startup, core checks for interrupted training before it asks the supervisor to start
the engines. Standard and Lean start llama.cpp. Turbo and Max start Gufo. All use the embedding server.
A profile selected in Settings takes precedence over the original configuration. Dream can stop and
restart the engines independently while the desktop server stays up. Passing `--reconfigure`
or a new `--engine-url` replaces the configuration.

To set up or repair Dream on a supervised desktop, install `jq` and `zstd`, then run the following command from the checkout.

```sh
./install.sh dream
```

The installer verifies the release evaluation pack and sets `[dream] trainer_image` to the matching digest.
It checks for 125 GiB of free space before offering the ~114 GB BF16 checkpoint. The download
defaults to **no**. Passing `--yes` accepts it. Use `--no-dream-base` to skip the download.
Once the checkpoint is complete, the installer pulls the pinned trainer if needed and runs
`ot dream doctor --local`, which briefly stops the engines. Use `--skip-doctor` to defer the
[local Dream checks](install.md#verify-dream-locally).

### Use it from your phone

Install Tailscale on the Linux desktop and the phone and sign in to the same tailnet.
The default desktop install leaves Tailscale permissions alone. To let the remote access
switch manage HTTPS, run this once as the user who runs OpenTruffle, from the checkout:

```sh
./install.sh tailscale
```

This uses `sudo` to make your user the [Tailscale operator](https://tailscale.com/docs/reference/tailscale-cli#set)
for the whole machine, including other services. It leaves an existing operator in place.
It does not publish the app or reinstall anything. For a new install you can include
the same step with `./install.sh --tailscale-operator`.

Turn on remote access in onboarding or **Settings → Remote access**. On the phone, connect
Tailscale and open the HTTPS address shown there, such as `https://<machine>.<tailnet>.ts.net`.
`localhost` on the phone points back to the phone.

To keep Tailscale under a different account, an administrator can manage
[Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) manually. First check
`tailscale serve status` for an unused HTTPS root on port 443 with Funnel off. With the
default OpenTruffle port, run:

```sh
sudo tailscale serve --bg --https=443 http://127.0.0.1:7300
```

The switch recognizes that proxy. To remove it manually, verify the target is still
OpenTruffle and run `sudo tailscale serve --https=443 --set-path=/ off`.

### Try the seeded sandbox demo

To explore the pre-populated 90-day Maya Lindqvist persona without installing a background service:

```sh
./install.sh demo
```

Open `http://127.0.0.1:7480` and sign in with **`devworld e2e passphrase`**.

### Check status or uninstall

```sh
./install.sh status              # service, HTTP health, CLI, and launcher status
./install.sh uninstall           # stop service and remove CLI + Omarchy web app (keeps data)
./install.sh uninstall --purge   # also delete ~/.local/share/opentruffle and ~/.config/opentruffle
```

---

## Full Strix Halo appliance install on Omarchy

If you are running Omarchy on AMD Ryzen AI MAX+ 395 (Strix Halo, 128 GB unified memory) and want the full hardened appliance (`opentruffle` service user, rootless Podman Quadlets, TPM2-sealed `systemd-creds` vault, LAN TLS + Avahi, air-gap `nftables`, Tailscale, and nightly Dream training):

1. Verify your hardware and Omarchy setup without changing anything:

   ```sh
   ./install.sh preflight
   ```

2. Preview every system change first:

   ```sh
   ./install.sh appliance --dry-run
   ```

3. Run the appliance installer from this checkout (builds the code locally with `--from-source`):

   ```sh
   ./install.sh appliance
   # Or directly:
   sudo bash deploy/install.sh --from-source
   ```

   To install the signed release instead, see [install.md](install.md#install).

### How the appliance installer integrates with Omarchy

- **Packages (`omarchy-pkg-add`)**: Uses `omarchy-pkg-add` (falling back to `pacman -S --noconfirm --needed` on plain Arch). It never runs `pacman -Syu`, so it stays compatible with Omarchy's `omarchy update` guard hook.
- **Bootloader & GPU memory (`omarchy-boot-cmdline`)**: Writes the `opentruffle` parameter group (`amd_iommu=off ttm.pages_limit=29360128`, or `iommu=pt` with `--keep-iommu`) via `omarchy-boot-cmdline set opentruffle ...` and rebuilds boot images via `omarchy-boot-rebuild`. Both Limine (`/etc/limine-entry-tool.d/`) and `systemd-boot` (`/etc/cmdline.d/`) are supported. Omarchy's higher `amd-gpu-memory.conf` `ttm.pages_limit` values (e.g. `30524308`, ~116 GiB) are recognized and accepted by the installer's cmdline check.
- **Firewall (UFW)**: Omarchy enables UFW with default-deny incoming rules. When LAN mode is enabled (default), the installer adds UFW rules allowing port `7443/tcp` from RFC 1918 private LAN ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) only. Multicast mDNS (`5353/udp`) is already allowed by Omarchy's default UFW `before.rules`. Passing `--no-lan` removes the port `7443` rules.
- **Air-gap mode (`nftables`)**: `opentruffle-airgap.service` uses its own `inet opentruffle_airgap` table and orders after `ufw.service`, leaving Omarchy's UFW rules untouched.
- **Tailscale**: Arch/Omarchy ships `tailscale` in `extra` (no external apt/dnf repo needed). Note that the appliance sets `tailscale set --operator=opentruffle` so core can manage `tailscale serve`; if you previously ran `omarchy install service tailscale`, Tailscale only supports one non-root operator at a time.
- **Desktop Web App**: At the end of install (unless `--no-desktop` is passed), the installer registers the **opentruffle** web app for the invoking user (`$SUDO_USER`). Manage it anytime with:

  ```sh
  bash deploy/install.sh desktop-app            # install or refresh launcher
  bash deploy/install.sh desktop-app --remove   # remove launcher
  ```

- **Optional video/audio decoding**: Install `ffmpeg` with `omarchy pkg add ffmpeg` for video captions and iOS Safari MP4 dictation.

### Removing kernel parameters later

If you uninstall the appliance and want to remove its kernel parameters on Omarchy:

```sh
sudo omarchy-boot-cmdline unset opentruffle
sudo omarchy-boot-rebuild
```
