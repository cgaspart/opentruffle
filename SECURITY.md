# Security policy

opentruffle runs on a machine in your home, holds your mail, calendar and credentials, and acts on
your behalf. Security reports are welcome and taken seriously.

## Status

opentruffle is **pre-release**. No release has been published, and the software has not yet run on
the Strix Halo hardware it targets: the installer, the systemd units, the firewall rules and the
container setup are tested in containers and with fakes, not on a real box. Treat it accordingly.
There are no supported versions yet; fixes land on `main`.

## Reporting a vulnerability

Report privately through GitHub: open the repository's **Security** tab and choose **Report a
vulnerability**. That opens a private advisory that only you and the maintainers can see.

Please do not open a public issue, pull request or discussion for a vulnerability, and do not
include exploit details in one. If the **Report a vulnerability** button is missing, open an
issue that says only that you have a security report to make, with no details, and a maintainer
will set up a private channel.

A useful report includes:

- what an attacker can do, and what they need first (network position, an API key and its scope,
  a malicious app, a crafted email or web page);
- the commit you tested, and whether it was a development setup (`pnpm dev`) or an installed box;
- steps to reproduce, or a proof of concept;
- any fix or mitigation you have in mind.

This is a volunteer project and cannot promise response times. We will tell you whether we can
reproduce the problem, agree a disclosure date with you once a fix exists, and credit you in the
advisory unless you prefer otherwise.

## Threat model in brief

opentruffle is a **single-owner appliance on a home network**. It has one account. It is reached
over the LAN (`https://opentruffle.local:7443`, with a local certificate authority) or over the
owner's Tailscale network, and it is not designed to be exposed to the public internet.

The owner and the devices they signed in are trusted. Everything else is not:

- **Other devices on the LAN or the tailnet.** Every request needs a session or an API key; being
  on the network is not enough. API keys are limited by scope, and privileged routes need a
  browser session or an `admin` key.
- **Content the assistant reads**: email, chat messages, web pages, feeds, files and the output
  of tools. It must not be able to make the assistant write, send, buy or delete without the
  owner's approval, and it must not overwrite what the owner told the assistant directly.
- **Apps and remote MCP servers.** App code runs in rootless containers with a read-only root
  filesystem, no capabilities and its own network, and gets only its own connection's secrets.
  Tools the assistant writes run in a container that cannot reach the box's loopback services
  and gets no credentials. Neither kind of container is limited in which internet hosts it can
  reach, except in air-gap mode, where tools run with no network.
- **Other local users on the box.** Data is owned by the `opentruffle` service user (mode 0700),
  and the vault key is sealed with `systemd-creds`.
- **The release channel.** Releases, their manifests and the installer are signed with minisign;
  container images are pinned by digest.

[docs/architecture.md](docs/architecture.md#12-security-and-privacy) describes the mechanisms.
The known gaps in them are listed in [docs/status.md](docs/status.md#security-and-access), and
every outbound connection the box makes in [docs/privacy.md](docs/privacy.md).

## Scope

In scope:

- core: authentication, sessions, API keys and scopes, the HTTP API, the OpenAI-compatible API,
  the MCP server and the PWA;
- the permission gate and approvals, including ways for untrusted content (prompt injection) to
  cause a write, a payment or a disclosure without approval;
- memory trust boundaries: untrusted content overwriting or impersonating what the owner said;
- isolation of apps, self-authored tools and the browser container, and access to the vault;
- the installer, the update path and signature checks, the root helpers and their polkit rules,
  the LAN certificate authority, and the air-gap firewall rules;
- the `ot` command line: credential storage and TLS trust decisions;
- anything that sends data off the box without the owner having turned it on.

Out of scope:

- vulnerabilities in third-party software (engines, models, Podman, Tailscale, npm or Python
  dependencies) that opentruffle does not make worse. Report those upstream; tell us if a pinned
  version needs to move;
- attacks that need root on the box, physical access to it, or the owner's passphrase or a
  signed-in device;
- an app doing what its manifest declares after the owner chose to install it and granted it
  write access;
- development setups: `dev = true`, `pnpm dev`, the mock engines and the devworld demo, whose
  passphrase is published in [docs/development.md](docs/development.md);
- a model saying something wrong or unwanted when nothing is written, sent or disclosed as a
  result;
- denial of service by the signed-in owner, and missing rate limits without a concrete impact;
- the bundled site skills breaking or being blocked by the sites they drive.

When you are unsure whether something is in scope, report it privately anyway. Please test only
against your own installation.
