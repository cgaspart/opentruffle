## What changed and why

<!-- One change per pull request. See CONTRIBUTING.md. -->

## How it was tested

<!-- The commands you ran and what they showed. Say what you could not test: "not run on hardware" is a normal thing to write. -->

## Checklist

Before merging:

- [ ] `pnpm lint`, `pnpm typecheck`, `pnpm build` and `pnpm test` pass locally.
- [ ] Tests cover the change. A bug fix has a test that fails without it.
- [ ] The extra checks for what I touched ran (delete the lines that do not apply):
  - [ ] a user journey or `packages/web`: `pnpm --filter @opentruffle/web test:e2e` and `pnpm test:e2e`
  - [ ] `python/dream-trainer` or `scripts/`: `uv run ruff check .` and `uv run pytest` in `python/dream-trainer`
  - [ ] `deploy/`: `deploy/test/run.sh all`
  - [ ] app runners, sandbox, browser container, mail or calendar connectors: `pnpm test:containers`
- [ ] Package boundaries hold: other packages are reached only through interfaces in `packages/shared`, and only `packages/server/src/core.ts` wires packages together.
- [ ] Contract changes (`packages/shared`) are backward compatible and in their own small pull request.
- [ ] Migrations are in the package's number range (`MIGRATION_RANGES`).
- [ ] Nothing that needs the GPU, Podman, systemd or the network runs in `pnpm test`: it is behind an injectable runner with a fake.
- [ ] No telemetry and no new outbound call that is on by default; anything that reaches the internet is off in air-gap mode.
- [ ] New dependencies are pinned to an exact version, their licenses are named above, and `THIRD-PARTY-NOTICES.md` lists anything else that is not the project's own work.
- [ ] No secrets, real personal data or data that may not be redistributed (`gitleaks dir --no-banner --redact .` reports no leaks).
- [ ] The documents in `docs/` that mention a changed command, flag, path, port, default, route or setting are updated.
- [ ] Performance numbers say where they come from, and nothing is presented as measured on the target hardware unless it was.
