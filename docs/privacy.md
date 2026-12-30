# Privacy: what leaves the box

This document lists every network connection opentruffle makes to something outside the box, what
starts it, whether it happens on a fresh install, and whether air-gap mode stops it. It also says
what air-gap mode does and does not block, and where your data is stored on disk. Every row was
checked against the code named beside it; where something could not be checked, it says
**unverified**.

It covers opentruffle's own processes: core, the engines, the containers it starts, the installer
and the `ot` CLI. It does not cover the operating system underneath (package updates, time
synchronisation, the system resolver), which behaves as your distribution configures it.

## The short version

- **There is no telemetry.** No analytics, usage statistics or crash reports are sent to the
  project or to anyone else. The repository has no dependency or code that does this.
- **A fresh install is not silent.** Without you connecting any account, the assistant can search
  the web and fetch pages, the morning briefing runs every day and may search for news, links you
  type are fetched for a preview, and opening the app catalog asks GitHub for the catalog index.
  The first table below lists these.
- **Everything else starts with you**: connecting an account, installing an app, turning on
  notifications, remote access, the daily release check or the frontier handoff.
- **Models run on the box.** Conversations, memory, embeddings, speech-to-text, text-to-speech and
  Dream training are computed locally. The only way a prompt reaches a hosted model is the
  frontier handoff, which is off by default.
- **Air-gap mode** drops everything the service user sends to the internet, including DNS, and
  turns the internet features off. The local network stays reachable. See
  [Air-gap mode](#air-gap-mode).

## Outbound connections

"On by default" means: it can happen on a box you have just installed and set up, before you
connect an account or change a setting. "Stopped by air-gap" refers to
[air-gap mode](#air-gap-mode).

### On a fresh install

| Connection | Goes to | What starts it | On by default | Stopped by air-gap |
| --- | --- | --- | --- | --- |
| Web search (`web_search`) | The local SearXNG container (`ot-searxng`), which sends the query to public search engines. If you pick Brave or Exa as the provider and store a key, the query goes to that service instead. | The assistant calls the tool, in a conversation or in a background run (morning briefing, Bulletin, schedules). It is a read tool, so it needs no approval. | Yes | Yes |
| Web fetch (`web_fetch`) | Any public web address the assistant chooses. Loopback, link-local and private LAN addresses are refused. | The assistant calls the tool. A read tool, no approval. | Yes | Yes |
| Link previews | The page behind a link you typed in a message. Core fetches it for its title, description and image address, for at most 3 links per message. Links the assistant writes are not fetched. | Sending a message that contains a link. | Yes | Yes |
| Morning briefing | No destination of its own: it is a scheduled run (08:30 by default) that may call `web_search` and `web_fetch`. With no feed connected, its prompt tells the assistant to search the web for news. | The daily schedule. Turn it off in Settings → Schedules. | Yes | The web tools are off; the briefing still runs on local data |
| App catalog index | `https://raw.githubusercontent.com/opentruffle/apps/main/index.json` and its `.minisig` signature. The address is built in and has no setting. | Listing the catalog: the "Add apps" panel in Settings → Apps, the Apps step of onboarding, the assistant's `app_search` tool, and the daily app update check when an app from the catalog is installed. The answer is cached for one hour. | Yes | Yes |
| Box browser | The websites the assistant opens in the box's Chromium (`ot-browser` container). | The assistant uses the browser tools. With the default Read only permission it can open pages, follow links and fill fields, but not press buttons, submit forms or pay. | Yes | Yes (the browser is off) |
| Air-gap check | One TCP connection to `1.1.1.1` port 443. No data is sent and the socket is closed at once. | Each time air-gap is switched on or off (when it is switched off, the connection succeeds), `ot airgap status`, and the Privacy panel while air-gap is on. `sudo install.sh airgap verify` does the same check with `curl https://1.1.1.1` as the service user. | Only when you use the switch or the check | It is the test: in air-gap mode the firewall drops it |
| LAN name and listener | Not the internet: the box announces `opentruffle.local` on your network by mDNS (Avahi) and listens for HTTPS on port 7443 on every interface. | Installing without `--no-lan`. | Yes | No. Air-gap mode leaves the local network alone |

Code: `packages/connectors/src/web` (search and fetch), `packages/agent/src/link-previews.ts`,
`packages/proactive/src/briefing.ts`, `packages/apps/src/catalog.ts`, `packages/browser`,
`verifyAirgap` in `packages/server/src/system.ts`, `deploy/lib/airgap.sh`, `deploy/lib/mdns.sh`.

Two notes on this table:

- The project has not published a catalog index, so today the catalog request fails and the App
  Store is empty. The request is still made. It is made before the signing key is checked, and in
  development mode (`dev = true`) an index is accepted without a signature.
- Requests from `web_fetch` and the feed reader carry a `User-Agent` that names opentruffle and
  links to its repository.

### After you turn something on or connect an account

None of these happens until you do what the second column says.

| Connection | What turns it on | Goes to | Stopped by air-gap |
| --- | --- | --- | --- |
| Built-in connectors: Gmail, Google Calendar and Contacts; IMAP/SMTP; CalDAV/CardDAV; Slack; Telegram; Discord; Spotify; Notion; GitHub; Alpha Vantage; arXiv; Internet Archive; RSS and Atom feeds; Mercury; eBay | Connecting an account, or adding a feed | That service's API, on each tool call and on the connector's background cycle (the feed reader runs hourly, for example). Notion and GitHub are reached through their hosted MCP servers (`mcp.notion.com`, `api.githubcopilot.com`); GitHub signs in via OAuth Device Flow (`github.com`) and polls `api.github.com/notifications`. | Yes |
| Home Assistant, Files and Obsidian folders | Connecting them | Your Home Assistant address, or folders on the box | Not when the address is on the local network: these are the only connectors that work in air-gap mode. Core does not refuse a Home Assistant address on the internet in air-gap mode; the firewall rule is what drops it |
| Remote MCP servers | Adding one in Settings → Apps | The server's address, plus its OAuth metadata and token endpoints during sign-in | Yes |
| Apps you install | Installing from a git URL, an OCI image or the catalog | The git host or container registry at install time, then whatever the app itself contacts. opentruffle does not filter an app's connections per host ([app-sdk.md](app-sdk.md#1-the-manifest-opentruffleappyaml)). | Yes (an app that needs the internet has its cycles skipped and its tools refused) |
| Daily app update check | Having a container app installed from the catalog or from an OCI tag | 04:45 every day: the catalog index for catalog apps, and `podman pull` from the app's registry for apps installed from a tag. A newer image is pulled, applied and the app restarted without asking. Apps installed from a folder, a git URL or a digest are skipped. | Yes |
| Self-authored tools | Approving a tool the assistant wrote (`tool_create` always asks) | The tool's sandbox container has outbound network access, so its Python code can reach any internet address. It cannot reach the box's own loopback services. | Yes (the container then runs with `--network none`) |
| Web Push | Turning notifications on for a device | The push service of that device's browser vendor (Apple, Google, Mozilla or Microsoft). The payload is encrypted for the browser; the service sees that a message was sent, when, and its size. | Yes |
| Telegram and ntfy notifications | Configuring them in Settings → Notifications | `api.telegram.org`, or the ntfy server you entered | Yes, except an ntfy server on the local network |
| Ambient light | Configuring a WLED or Home Assistant light | The address you entered | Only when the address is not on the local network |
| Frontier handoff (`ask_frontier`) | Turning it on and storing an Anthropic or OpenAI key. By default every use asks for approval. | The provider's API, with the text the assistant chooses to send | Yes |
| Remote access | Turning it on in Settings → Remote access | Core runs the `tailscale` command (`up`, `serve`, `status`, `down`). Tailscale's daemon then talks to your tailnet's coordination server (Tailscale's, or your Headscale). | Yes. Turning air-gap on switches remote access off and tries to remove the matching HTTPS root. On the appliance it also runs `tailscale down` |
| Release check | Turning on "Check for updates", or pressing "Check now" (which works with the daily check off) | `api.github.com` for the latest release of the configured repository, daily at 05:15. A newer release is downloaded from GitHub in the background; applying it is a separate action. | Yes |
| Model downloads | Running `ot models pull`, or the installer doing so | `huggingface.co` for the chat, embedding and reranker models (with `HF_TOKEN` if you set one), and GitHub release assets of `k2-fsa/sherpa-onnx` for the speech models | Yes (`ot models pull` refuses to run while air-gap mode is on) |
| Server tasks | Turning on Settings → Permissions → Server tasks (off by default) and starting a task from chat, the API or `ot tasks` | `huggingface.co` for custom model discovery and verified downloads (`models/custom/`), `pkgs.tailscale.com` and the Tailscale coordination server for Tailscale setup, or your distribution's package repositories for approved named package installs | Yes (air-gap blocks outbound server task operations and cancels active internet transfers) |

Code: `packages/connectors/src/*`, `packages/apps/src` (`installer.ts`, `updater.ts`, `oauth.ts`,
`mcp-manager.ts`), `packages/sandbox/src/runner.ts`, `packages/notify/src`, `packages/ambient/src`,
`packages/inference/src/frontier.ts`, `registry.ts` and `custom-models.ts`,
`packages/agent/src/server-tasks/*`, `packages/server/src/system.ts` and `updates.ts`,
`packages/speech/src/models.ts`.

The Dream trainer is not in this table because it has no network at all: its container is started
with `--network none` (`packages/dream/src/trainer-client.ts`).

### At install and update time

`install.sh` runs as root and needs the internet. It downloads:

| What | From |
| --- | --- |
| Distribution packages (Podman, Avahi, nftables, minisign and others) | Your distribution's repositories |
| The Tailscale package, its repository file and signing key | `pkgs.tailscale.com` |
| Node.js, checked against a pinned sha256 | `nodejs.org` |
| The release tarball, its manifest and their minisign signatures | GitHub releases of the repository in `OT_GITHUB_REPO` |
| Container images, by digest | The registry named in the release (`ghcr.io/<owner>` for a fork) |
| Models | `huggingface.co`, and GitHub release assets of `k2-fsa/sherpa-onnx` for speech |

`sudo install.sh update` downloads a release the same way. The appliance installer also enables the
`tailscaled` service on every install, before you turn remote access on. Whether the daemon
contacts anything before you sign in to a tailnet was not checked (**unverified**).

Code: `deploy/install.sh`, `deploy/lib/packages.sh`, `release.sh`, `images.sh`, `models.sh`,
`update.sh`, `user.sh`.

### From your browser and other clients

The PWA runs on your phone or computer, which the box's firewall does not control.

- The PWA talks only to the box. Its content security policy limits scripts, fonts, media, frames
  and `fetch` requests to the box's own origin, and the fonts are bundled. Two things are wider:
  images may load from any `https:` address, under the rules below, and the policy permits
  WebSocket connections to any host. The PWA's own code opens none; the browser sign-in viewer
  opens one, to the box.
- **Replies never load remote content.** A remote image in a message is shown as a link.
- **Home cards** load a remote image only after you allow that image's host.
- **App icons** given as an `https://` address (by an installed app or a catalog entry) are loaded
  by your browser from that address, which tells that host your device's IP address. They are not
  loaded when air-gap mode is on.
- **The `ot` CLI** talks only to the box you logged in to. `ot scan` sends mDNS queries on the
  local network. Its API key is stored in `~/.config/opentruffle/cli.json` (or
  `$XDG_CONFIG_HOME/opentruffle/cli.json`, or the path in `OT_CLI_CONFIG`) with mode 0600.
  `ot login` to another machine over plain `http://` sends the passphrase unencrypted; use the
  `https://` LAN address on port 7443 or the Tailscale address.
- **Local Dream controls.** With `--local`, Dream status, start, wake and doctor use the
  service owner's Unix socket at `<data>/run/control.sock` (mode 0600). They need no API key.
  The installer can also run doctor directly while the service is stopped. Keep the full
  reports private because they can include lesson summaries, paths and model output.
- **[Held-out Dream comparisons](benchmarks.md#run-the-held-out-comparison).**
  `scripts/dream-probe.py` sends prompts directly to the llama.cpp process on
  `127.0.0.1`. It does not follow redirects or send accepted answers or credentials.
  The output file you choose contains the prompts and replies. Standard output includes
  only measurements and a hash of the case file.

Code: `packages/server/src/static.ts` (the policy), `packages/web/src/lib/markdown.ts`,
`packages/web/src/views/home/CardImage.tsx`, `packages/web/src/views/convo/ToolIcon.tsx`,
`packages/web/src/views/settings/apps/AppsSection.tsx`, `packages/cli/src`.

### Development and tests

Working on the code makes its own connections, none of them from a running box:

- `pnpm install` downloads packages from the npm registry, `uv sync` from PyPI, and
  `pnpm exec playwright install` downloads browsers.
- The first `pnpm test` downloads a 332 KB voice-activity model from GitHub into
  `~/.cache/opentruffle-test-models/`. `OT_SPEECH_OFFLINE=1` prevents it
  ([development.md](development.md#tests)).
- `pnpm dev` is a real core in development mode, so the rows above apply to it. The devworld demo
  stack is different: it refuses every connection except to loopback.

## Air-gap mode

You switch it in Settings → Privacy, with `ot airgap on` or with `sudo install.sh airgap on`.
[install.md](install.md#air-gap-mode) has the commands.

**What it does.**

- It loads an nftables table (`inet opentruffle_airgap`, `deploy/nftables/airgap.nft`) that
  applies to packets sent by the `opentruffle` user. Rootless Podman runs under that user, so the
  engines, the browser, the sandbox and app containers are covered. The table drops DNS (ports 53
  and 853, including the local resolver), drops traffic to Tailscale's address range and
  interfaces, accepts loopback, private (RFC 1918), link-local and IPv6 unique-local addresses,
  and drops everything else.
- Core turns off the features that need the internet: web search and fetch, link previews, the
  frontier handoff, the app catalog and app installs, the browser, remote access, release checks,
  app updates, remote MCP servers and every connector that needs the internet. An app that declares
  `requires_internet: true` has its background cycles skipped and its tool calls refused.
- A marker file (`/var/lib/opentruffle/airgap.on`) records the state, so the rules are loaded
  again after a reboot.

**What it does not do.**

- **It does not isolate the box from your local network.** The LAN listener on port 7443 keeps
  answering, the box can still reach private addresses, and a device on your network can still
  reach the box. A LAN ntfy server, a WLED light, Home Assistant and the Files connector keep
  working.
- **It covers one user.** Processes running as root or as another user are not filtered: the
  operating system's updates and time synchronisation, the Tailscale daemon (which core takes
  down), and anything else you run on the machine.
- **DNS is dropped as packets, which may not stop every lookup.** The rules drop what the service
  user sends to ports 53 and 853, so give local services to connectors by IP address. On a system
  where name lookups go to `systemd-resolved` over its local socket, a lookup made by core could
  still be forwarded by the resolver under its own user: the name would reach your DNS server even
  though the connection that follows is dropped. This was read from the rules and not tried on a
  box (**unverified**). Containers are not affected. Whether `.local` names resolve through Avahi
  in this mode was not checked either.
- **It does not reach your devices.** A phone showing the PWA is outside the box's firewall. The
  PWA stops loading remote app icons in air-gap mode, and that is all it can do.
- **It does not delete anything already downloaded** or revoke tokens held by services you
  connected earlier.

The Verify panel and `ot airgap status` show the drop counter and run the test connection
described in the first table.

## Where data is stored

Everything opentruffle knows about you is on the box's disk. Nothing is stored with the project.

| Path | What it holds |
| --- | --- |
| `/var/lib/opentruffle/db/opentruffle.sqlite` | Conversations, memory, the profile, cards, schedules, app and connection records, Map coordinates, Dream nights and lessons, the audit log, and the hashes of your passphrase, recovery codes and API keys |
| `/var/lib/opentruffle/blobs/sha256/` | Attachments, thumbnails, audio and meeting recordings, by content hash |
| `/var/lib/opentruffle/vault/vault.age` | Credentials and tokens for connected services, encrypted with age. The key is sealed with `systemd-creds` in `/etc/opentruffle/vault.cred` (to the TPM when there is one) |
| `/var/lib/opentruffle/models/`, `adapters/`, `dream/`, `evals/` | Model files (including user-downloaded custom models under `models/custom/`), every Dream adapter with the text of the lessons it was trained on, a night's working files (deleted when the night ends), and the eval pack |
| `/var/lib/opentruffle/server-task-backups/` | Protected (`0600`) pre-edit file backups kept by background server tasks so edits in authorized project folders can be undone safely |
| `/var/lib/opentruffle/apps/`, `tools/`, `skills/` | Installed apps and their data, the tools the assistant wrote, and skills |
| `/var/lib/opentruffle/browser-profiles/` | The box browser's profiles, including the cookies of sites you signed in to |
| `/var/lib/opentruffle/backups/`, `exports/` | Nightly backups (not encrypted, see [install.md](install.md#backups)) and data exports |
| `/var/lib/opentruffle/cache/`, `updates/`, `restore/`, `run/`, `engines/` | Engine slot caches, downloaded releases, a staged restore, the control socket and engine launch files |
| `/etc/opentruffle/` | `opentruffle.toml`, the sealed vault and push keys, the LAN certificate and its CA, the release signing key |
| The system journal | Logs of core and the engines (`ot logs`) |

`/var/lib/opentruffle` has mode 0700 and belongs to the `opentruffle` user. Apart from the vault,
the files are not encrypted by opentruffle: anyone with root on the machine, or with the disk in
their hands, can read them. Use full-disk encryption if that matters to you.

**Getting your data out.** Settings → Privacy → Export writes one archive with a copy of the
database, the attachments, Dream lessons and adapters, and self-authored tools and skills. The
database copy has no sign-in material (passphrase, API keys, recovery codes, passkeys, sessions,
push subscriptions and app tokens are removed), and the vault and the models are left out
(`runExport` in `packages/server/src/backup.ts`).

**Deleting.** What "forget" removes and what it does not reach is described in
[features.md](features.md#memory). Factory reset is in
[install.md](install.md#factory-reset).

## What is not verified

- Nothing here was observed on a running Strix Halo box. The rows come from reading the code and
  from tests against fakes, not from a packet capture.
- Chromium in the box browser makes background requests of its own (component updates, safe
  browsing and the like). They were not audited.
- The `tailscaled` daemon's traffic before and after sign-in was not audited.
- Which search engines SearXNG queries depends on SearXNG's default settings, which opentruffle
  uses unchanged.
- What an installed app, a remote MCP server or a self-authored tool sends is up to that code.
  opentruffle limits what they can read (they never receive vault secrets they were not given,
  and tools go through the permission gate), not where they connect.
- Whether a name lookup by core can leave through `systemd-resolved` in air-gap mode, and whether
  `.local` names resolve there.
