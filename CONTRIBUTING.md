# Contributing to opentruffle

Thank you for looking at the project. Contributions of every size are welcome: bug reports, fixes,
documentation, new connectors and apps, and above all results from real hardware.

opentruffle is at its first release and **has run on only one machine with its target hardware (AMD
Strix Halo), as a desktop install**. It was developed mostly on machines without that GPU, with
everything that needs the GPU, Podman or systemd behind a fake. If you own a Ryzen AI Max+ 395 machine (or another Linux GPU box you want to test),
running preflight or the installer and telling us what happened is the most valuable thing you can do. See
[Reporting results from real hardware](#reporting-results-from-real-hardware) and
[docs/hardware.md](docs/hardware.md).

- [Ground rules](#ground-rules)
- [Setting up](#setting-up)
- [Checks before a pull request](#checks-before-a-pull-request)
- [Package boundaries](#package-boundaries)
- [Testing without the hardware](#testing-without-the-hardware)
- [Reporting results from real hardware](#reporting-results-from-real-hardware)
- [Documentation](#documentation)
- [Pull requests](#pull-requests)

## Ground rules

- Be kind. The [code of conduct](CODE_OF_CONDUCT.md) applies everywhere the project lives.
- **Do not report security problems in public issues.** Follow [SECURITY.md](SECURITY.md).
- **Keep the privacy promise.** No telemetry, no new outbound calls that are on by default, and
  everything that reaches the internet must be switched off in air-gap mode. Any outbound
  connection you add or change gets a row in [docs/privacy.md](docs/privacy.md) in the same pull
  request.
- Your contribution is licensed under the project's [GNU AGPLv3 license](LICENSE). Only submit work you
  have the right to submit. When you bring in code, data, fonts, images or audio from somewhere
  else, say so in the pull request with its license, and add it to
  [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
- opentruffle is an independent project. Do not use Deepshard's product names, logos or marketing
  text for features, identifiers or UI copy.

## Setting up

You need none of the target hardware to develop. Node.js 22.18 or newer and pnpm 10 are enough to
start, on macOS or Linux:

```sh
git clone <your fork> opentruffle
cd opentruffle
pnpm install
pnpm dev          # mock-llm on :7301, core on :7300, the PWA on :5173
```

[docs/development.md](docs/development.md) is the reference for everything else: the full list of
tools and versions, the four ways to run the project (an empty box on mock engines, the seeded
demo, the PWA against a fake backend, a real model), the repository layout, every command, the
test tiers with their ports and environment variables, and what CI runs.
[docs/architecture.md](docs/architecture.md) explains how the system fits together.

## Checks before a pull request

Always run these four. They are what CI runs first (`.github/workflows/ci.yml`):

```sh
pnpm lint
pnpm typecheck
pnpm build
pnpm test
```

Then run what matches the code you touched. What each command does and needs is described in
[docs/development.md](docs/development.md#commands).

| You changed                                                                          | Also run                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anything in `packages/web`                                                           | `pnpm --filter @opentruffle/web test:e2e` and the suite of the view you touched (`test:e2e:home`, `test:e2e:map`, `test:e2e:dream`, `test:e2e:settings`). CI does not run these, so say in the pull request that you did. |
| A user journey                                                                       | `pnpm test:e2e`                                                                                                                                                                                                           |
| `python/dream-trainer` or `scripts/build-evals-pack.py`                              | `cd python/dream-trainer && uv run ruff check . && uv run pytest`                                                                                                                                                         |
| `deploy/`                                                                            | `deploy/test/run.sh all`, or the part you touched                                                                                                                                                                         |
| App runners, the sandbox, the browser container, or the mail and calendar connectors | `pnpm test:containers`                                                                                                                                                                                                    |
| Inference clients or engine flags                                                    | `OT_ENGINE_URL=http://127.0.0.1:8080 pnpm test:real` against any OpenAI-compatible server you have                                                                                                                        |

While you work, run one package's tests with `pnpm exec vitest run --project <package>`.

## Package boundaries

The repository is a pnpm workspace of packages with one composition root. These rules keep it
workable, and reviews check them:

- **Contracts live in [`packages/shared`](packages/shared/src).** Every API body, route, event,
  card, schedule, Dream file and module interface is a zod schema or a TypeScript interface there.
  Change a contract in its own small pull request, before the code that needs it, and keep the
  change backward compatible (new routes, new optional fields).
- **A package may import `@opentruffle/shared` and `@opentruffle/kernel`.** It reaches any other
  package only through an interface declared in `shared`. Never import another package's
  internals.
- **Only [`packages/server/src/core.ts`](packages/server/src/core.ts) wires packages together.**
  Each domain package exports a `create<X>(deps)` factory, its HTTP routes and its tools; `core.ts`
  is the one place that knows them all.
- **Migrations go in your package's number range** (`MIGRATION_RANGES` in
  [`packages/shared/src/config.ts`](packages/shared/src/config.ts)). The migration runner refuses
  a file outside its owner's range.
- **Pin versions.** Dependencies use exact versions; engines and container images are pinned per
  release in `deploy/engines/versions.env`. Explain any new dependency in the pull request, with
  its license.
- **Keep the prompt prefix stable.** Each thread kind has a fixed toolset, and recall is appended
  after the user message, so the engine's prefix cache survives. Do not add per-turn content
  ahead of the conversation.

## Testing without the hardware

Nothing in the test suites needs a GPU. Keep it that way:

- Put anything that touches the GPU, Podman, systemd, Tailscale or the network behind an
  interface with an injectable runner, and test it with a fake. Look at how the existing code does
  it (`FakeSupervisor`, `FakeTrainer`, the scripted command executor of the Podman runner).
- Script model behaviour with [`packages/mock-llm`](packages/mock-llm): a llama-server stand-in
  driven by YAML scenarios, with deterministic embeddings.
- Use the fake clock (`createFakeClock` in `packages/kernel`) for anything that depends on time.
  Do not sleep in tests.
- A test that needs a real model, real containers or a real box belongs in the matching tier
  (`pnpm test:real`, `pnpm test:containers`, `pnpm test:hw`), not in `pnpm test`.

Say in the pull request what you could not test. "Not run on hardware" is a normal thing to write
here.

## Reporting results from real hardware

Open a **Hardware report** issue. It asks for the following; attach what you have.

1. **The machine**: model, CPU, memory, BIOS version and the UMA frame buffer setting,
   distribution, kernel (`uname -r`) and linux-firmware version.
2. **The install**: the release or commit, the command line, the profile, and whether it finished.
   If a step failed, the output from that step onward (`sudo bash install.sh -v` prints more).
3. **`ot doctor`**: run `sudo -u opentruffle ot doctor --json` and attach
   `/var/lib/opentruffle/doctor.json` and `/var/lib/opentruffle/engines/benchmark.json`. The
   benchmark holds the numbers we most want: prefill and decode tokens per second, time to first
   token, and KV cache plus compute memory.
4. **`pnpm test:hw`**, from a checkout on the box: the engine contract suite, a comparison against
   the install-time benchmark, a LoRA hot-swap and the Dream smoke test (`OT_HW_DREAM=0` skips the
   last one, which stops the engines for a few minutes).
5. **Dream**: include the `dream-check.json` printed by the hardware suite. For a scheduled
   run, follow the [unattended verification steps](docs/install.md#verify-an-unattended-window).
   Report the trigger, status, timing and morning service health. Keep the full Dream history,
   transcripts, datasets and adapters private.

Read what you attach before you post it. `doctor.json` and install logs contain your host name
and LAN addresses, and a log can contain a Tailscale name. Remove anything you would not publish.
Never post `/etc/opentruffle/*.cred`, the vault, an API key, your passphrase or recovery codes.

Results that show a problem are as useful as results that show success.

## Documentation

- The documents in `docs/` describe what the code does. When your change alters a command, flag,
  path, port, default, route or setting, update the document that mentions it in the same pull
  request.
- Each fact has one home, and the other documents link to it: what a feature does in
  [docs/features.md](docs/features.md), hardware compatibility in
  [docs/hardware.md](docs/hardware.md), benchmarks and the Dream experiment in
  [docs/benchmarks.md](docs/benchmarks.md), planned milestones in
  [docs/roadmap.md](docs/roadmap.md), a limit or something untested in
  [docs/status.md](docs/status.md), an outbound connection in [docs/privacy.md](docs/privacy.md),
  a command, port or test variable in [docs/development.md](docs/development.md), and anything
  about installing or operating a box in [docs/install.md](docs/install.md).
- Write plainly and directly. State what is not built or not verified.
- `pnpm lint` checks the formatting of Markdown outside `docs/` (`pnpm lint:fix` aligns the
  tables). Nothing checks links, so make sure the relative links and anchors you add resolve.
- Performance figures must say where they come from. Nothing in this repository has been measured
  on the target hardware yet, so do not present a number as a measurement unless you made it and
  say how.

## Pull requests

- Keep a pull request to one change. A contract change, a refactor and a feature are three pull
  requests.
- Describe what changed and why, how you tested it, and what you could not test.
- Add or update tests with the change. A bug fix comes with a test that fails without it.
- Do not commit secrets, real personal data or data you may not redistribute. Test fixtures use
  invented people and `example.com` addresses. `gitleaks dir --no-banner --redact .` should report
  no leaks; the allowlist in `.gitleaks.toml` is deliberately narrow.
- Fill in the checklist in the pull request template.
