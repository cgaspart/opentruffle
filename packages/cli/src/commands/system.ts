import {
  type AirgapVerify,
  ApiKeyScope,
  EngineProfile,
  type EngineProfile as EngineProfileT,
  type RemoteStatus,
  SETTINGS_KEYS,
  type SettingsKey,
  type StorageStatus,
  type SystemStatus,
  type UpdateInfo,
} from '@opentruffle/shared';
import { bool, type Command, intOption, list, requirePositional, str } from '../command.js';
import type { Ctx } from '../context.js';
import { ApiCallError, CliError, EXIT, UsageError } from '../exit.js';
import type { ApiClient } from '../http/client.js';
import { formatBytes, formatDuration, formatTime, rate, table } from '../output.js';
import { localCaSha256, prettyFingerprint } from './auth.js';

/**
 * Operations over core's local control channel: the HTTP API on 127.0.0.1:7300 (or a
 * `unix:` socket URL), authenticated with the CLI's API key. Unlike `install.sh profile`, a
 * profile switch here goes through core's supervisor, which checks models and memory, swaps
 * the engines and rolls back on failure (docs/install.md, "Profiles").
 */

function cancelled(ctx: Ctx): number {
  if (ctx.json) {
    ctx.printJson({
      ok: false,
      exit_code: EXIT.error,
      cancelled: true,
      error: { code: 'cancelled', message: 'cancelled' },
    });
  } else {
    ctx.err('cancelled');
  }
  return EXIT.error;
}

async function confirm(ctx: Ctx, question: string, yes: boolean, word?: string): Promise<boolean> {
  if (yes) return true;
  const answer = await ctx.io.prompt(question);
  if (answer === null) throw new UsageError('this needs confirmation: pass --yes');
  return word ? answer.trim() === word : /^y(es)?$/i.test(answer.trim());
}

function printStatus(ctx: Ctx, s: SystemStatus, origin: string, storage: StorageStatus | null = null): void {
  ctx.out(`opentruffle ${s.version} at ${origin}, up ${formatDuration(s.uptime_s * 1000)}`);
  ctx.out(`profile      ${s.profile}`);
  if (s.switching_to) ctx.out(`switching to ${s.switching_to}`);
  if (s.profile_error) ctx.out(`last switch  ${s.profile_error}`);
  ctx.out(`dream        ${s.dream_mode}`);
  ctx.out(`air-gap      ${s.airgap ? 'on' : 'off'}`);
  ctx.out(`remote       ${s.remote.on ? (s.remote.url ?? 'on') : 'off'}`);
  ctx.out(`speed        prefill ${rate(s.tok_s.prefill)}, decode ${rate(s.tok_s.decode)}`);
  const gtt = s.memory.gtt_total_bytes
    ? `, GTT ${formatBytes(s.memory.gtt_used_bytes)} / ${formatBytes(s.memory.gtt_total_bytes)}`
    : '';
  ctx.out(`memory       ${formatBytes(s.memory.used_bytes)} / ${formatBytes(s.memory.total_bytes)}${gtt}`);
  if (storage) {
    const level = storage.level === 'ok' ? '' : storage.level === 'low' ? ' (low)' : ' (critically low)';
    ctx.out(`disk         ${formatBytes(storage.free_bytes)} free of ${formatBytes(storage.total_bytes)}${level}`);
  }
  ctx.out(`jobs         ${s.jobs.queued} queued, ${s.jobs.running} running, ${s.jobs.failed_24h} failed (24 h)`);
  ctx.out('');
  ctx.out(
    table(
      s.engines.map((e) => [e.unit, e.state, e.health?.status ?? '-', e.health?.detail ?? '']),
      ['ENGINE', 'STATE', 'HEALTH', 'DETAIL'],
    ),
  );
  const lat = Object.entries(s.latency);
  if (lat.length) {
    ctx.out('');
    ctx.out(
      table(
        lat.map(([trigger, p]) => [
          trigger,
          `${Math.round(p!.p50_ms)} ms`,
          `${Math.round(p!.p90_ms)} ms`,
          `${Math.round(p!.p99_ms)} ms`,
          p!.n,
        ]),
        ['TRIGGER', 'P50', 'P90', 'P99', 'N'],
      ),
    );
  }
}

/** After `PUT /system/profile` (202): poll status until the profile's chat engine is healthy. */
async function waitForProfile(
  ctx: Ctx,
  client: ApiClient,
  profile: EngineProfileT,
  timeoutMs: number,
): Promise<SystemStatus> {
  const { PROFILES } = await import('@opentruffle/inference');
  const unit = PROFILES[profile].chatUnit;
  const deadline = ctx.deps.now() + timeoutMs;
  return ctx.deps.interrupts.scope(async (signal) => {
    let last = '';
    for (;;) {
      let s: SystemStatus | null = null;
      try {
        s = await client.call('GET /system/status', { signal });
      } catch (err) {
        if (signal.aborted) throw new CliError('stopped waiting (the switch continues on the box)', EXIT.interrupted);
        if (!(err instanceof CliError) || err.exitCode !== EXIT.tempfail) throw err;
      }
      if (s) {
        const engine = s.engines.find((e) => e.unit === unit);
        const line = `${s.profile}: ${unit} ${engine?.state ?? 'unknown'}${engine?.health ? `/${engine.health.status}` : ''}`;
        if (line !== last && !ctx.json) ctx.err(`  … ${line}`);
        last = line;
        if (!s.switching_to && s.profile === profile && engine?.state === 'active' && engine.health?.status === 'ok')
          return s;
        if (s.profile_error) throw new CliError(s.profile_error);
        if (!s.switching_to && engine?.state === 'failed')
          throw new CliError(`${unit} failed to start; core rolls back to the previous profile`);
      }
      if (ctx.deps.now() >= deadline)
        throw new CliError(`the ${profile} engines were not ready in time (check: ot status)`, EXIT.timeout);
      try {
        await ctx.deps.sleep(3000, signal);
      } catch {
        throw new CliError('stopped waiting (the switch continues on the box)', EXIT.interrupted);
      }
    }
  });
}

function printAirgap(ctx: Ctx, v: AirgapVerify): void {
  ctx.out(`air-gap      ${v.on ? 'on' : 'off'}`);
  ctx.out(
    `rules        ${v.nft_loaded ? 'loaded' : 'not loaded'}, ${v.drop_packets} packets / ${formatBytes(v.drop_bytes)} dropped`,
  );
  ctx.out(
    `test connect ${v.test_connect.target}: ${v.test_connect.blocked ? 'blocked' : 'NOT blocked'}${v.test_connect.detail ? ` (${v.test_connect.detail})` : ''}`,
  );
  if (v.disabled_features.length) ctx.out(`disabled     ${v.disabled_features.join(', ')}`);
}

/** Air-gap holds when it is off, or when on with the rules loaded and the test connect blocked. */
const airgapHolds = (v: AirgapVerify) => !v.on || (v.nft_loaded && v.test_connect.blocked);

/**
 * RemoteStatus with `lan_ca_sha256` filled from the CA on disk when core did not send it (an
 * older core) and the CLI runs on the box.
 */
function withLocalCa(ctx: Ctx, r: RemoteStatus): RemoteStatus {
  if (r.lan_ca_sha256) return r;
  const local = localCaSha256(ctx);
  return local ? { ...r, lan_ca_sha256: local } : r;
}

function printRemote(ctx: Ctx, r: RemoteStatus): void {
  ctx.out(`remote       ${r.on ? 'on' : 'off'} (tailscale ${r.tailscale})`);
  if (r.url) ctx.out(`url          ${r.url}`);
  if (r.login_url) ctx.out(`sign in      ${r.login_url}`);
  if (r.lan_url) ctx.out(`lan          ${r.lan_url}`);
  if (r.lan_ca_sha256) ctx.out(`lan ca       SHA-256 ${prettyFingerprint(r.lan_ca_sha256)}`);
}

/** The LAN CA fingerprint line of `ot status` (for `ot login --ca-fingerprint` on a new client). */
function printLocalCa(ctx: Ctx, fp: string | null): void {
  if (fp) ctx.out(`lan ca       SHA-256 ${prettyFingerprint(fp)} (for: ot login --ca-fingerprint)`);
}

const PROFILE_NOTES: Record<EngineProfileT, string> = {
  standard: 'llama.cpp Vulkan, Qwen4-35B-A3B UD-Q6_K_XL; Dream updates weights',
  lean: 'llama.cpp Vulkan, UD-Q4_K_XL (36 GB); no reranker',
  turbo: 'Gufo + DFlash2, Qwen4-35B-A3B (~2x throughput); Dream updates weights',
  max: 'Gufo, Qwen3.8-Flash-Next (65-95 GB); Dream off',
};

export const statusCommand: Command = {
  name: 'status',
  summary: 'engines, profile, memory, Dream, air-gap and remote state',
  description: `On the box it also prints the LAN certificate authority's SHA-256 fingerprint (read from
/etc/opentruffle/tls/ca.crt, no login needed), to pass to \`ot login --ca-fingerprint\` on a new client.`,
  maxPositionals: 0,
  async run(ctx) {
    const client = ctx.client({ auth: false });
    // Read from disk, so it works before anyone has logged in (only on the box itself).
    const lanCa = localCaSha256(ctx);
    if (!client.authenticated) {
      const auth = await client.call('GET /auth/status');
      if (ctx.json) ctx.printJson({ reachable: true, url: client.origin, auth, status: null, lan_ca_sha256: lanCa });
      else {
        ctx.out(
          `core is up at ${client.origin} (setup ${auth.setup_complete ? 'complete' : 'not done'}); run \`ot login\` for details`,
        );
        printLocalCa(ctx, lanCa);
      }
      return EXIT.ok;
    }
    const s = await client.call('GET /system/status');
    // Device health: free disk space (an older core has no `GET /system/storage`).
    const storage = await client.call('GET /system/storage').catch(() => null);
    if (ctx.json) ctx.printJson({ reachable: true, url: client.origin, status: s, storage, lan_ca_sha256: lanCa });
    else {
      printStatus(ctx, s, client.origin, storage);
      if (lanCa) {
        ctx.out('');
        printLocalCa(ctx, lanCa);
      }
    }
    return EXIT.ok;
  },
};

export const profileCommand: Command = {
  name: 'profile',
  summary: 'show or switch the engine profile (standard, lean, turbo, max)',
  subcommands: [
    {
      name: 'get',
      summary: 'the active profile',
      maxPositionals: 0,
      async run(ctx) {
        const p = await ctx.client().call('GET /system/profile');
        if (ctx.json) ctx.printJson(p);
        else ctx.out(p.profile);
        return EXIT.ok;
      },
    },
    {
      name: 'set',
      summary: 'switch profiles through core (checks models and memory, rolls back on failure)',
      usage: '<profile>',
      maxPositionals: 1,
      options: {
        wait: { type: 'boolean', description: "wait until the new profile's chat engine is healthy" },
        timeout: { type: 'string', value: '<seconds>', description: 'how long --wait waits (default 900)' },
      },
      async run(ctx, a) {
        const p = EngineProfile.safeParse(requirePositional(a, 0, 'profile'));
        if (!p.success) throw new UsageError(`profile must be one of ${EngineProfile.options.join(', ')}`);
        const client = ctx.client();
        const res = await client.call('PUT /system/profile', { body: { profile: p.data } });
        if (!bool(a, 'wait')) {
          if (ctx.json) ctx.printJson({ ok: true, profile: res.profile, ready: false });
          else ctx.out(`switching to ${res.profile} (follow with: ot status)`);
          return EXIT.ok;
        }
        const s = await waitForProfile(ctx, client, p.data, (intOption(a, 'timeout', { min: 1 }) ?? 900) * 1000);
        if (ctx.json) ctx.printJson({ ok: true, profile: s.profile, ready: true, engines: s.engines });
        else ctx.out(`${s.profile} is ready`);
        return EXIT.ok;
      },
    },
    {
      name: 'list',
      summary: 'the profiles and what they run',
      maxPositionals: 0,
      async run(ctx) {
        if (ctx.json)
          ctx.printJson({
            profiles: EngineProfile.options.map((name) => ({ name, description: PROFILE_NOTES[name] })),
          });
        else ctx.out(table(EngineProfile.options.map((n) => [n, PROFILE_NOTES[n]])));
        return EXIT.ok;
      },
    },
  ],
  usage: '[<profile>]',
  maxPositionals: 1,
  options: {
    wait: { type: 'boolean', description: 'with a profile: wait until its chat engine is healthy' },
    timeout: { type: 'string', value: '<seconds>', description: 'how long --wait waits (default 900)' },
  },
  description: '`ot profile` shows the active profile; `ot profile <name>` is `ot profile set <name>`.',
  async run(ctx, a) {
    const [first] = a.positionals;
    if (first === undefined) return profileCommand.subcommands![0]!.run!(ctx, a);
    if (!EngineProfile.safeParse(first).success) {
      throw new UsageError(`unknown profile "${first}" (one of ${EngineProfile.options.join(', ')})`);
    }
    return profileCommand.subcommands![1]!.run!(ctx, a);
  },
};

export const airgapCommand: Command = {
  name: 'airgap',
  summary: 'air-gap mode: block all internet egress of the box',
  subcommands: [
    ...(['on', 'off'] as const).map(
      (state): Command => ({
        name: state,
        summary:
          state === 'on'
            ? 'turn air-gap mode on (nftables drop, Tailscale down, cloud features off)'
            : 'turn air-gap mode off',
        maxPositionals: 0,
        async run(ctx) {
          const v = await ctx.client().call('POST /system/airgap', { body: { on: state === 'on' } });
          const holds = airgapHolds(v) && v.on === (state === 'on');
          if (ctx.json) ctx.printJson({ ok: holds, ...v });
          else {
            printAirgap(ctx, v);
            if (!holds) ctx.err('! the box does not report the requested state');
          }
          return holds ? EXIT.ok : EXIT.error;
        },
      }),
    ),
    {
      name: 'status',
      summary: 'current state, drop counters and a test connection (exit 1 if on but leaking)',
      aliases: ['verify'],
      maxPositionals: 0,
      async run(ctx) {
        const v = await ctx.client().call('GET /system/airgap/verify');
        if (ctx.json) ctx.printJson({ ok: airgapHolds(v), ...v });
        else printAirgap(ctx, v);
        return airgapHolds(v) ? EXIT.ok : EXIT.error;
      },
    },
  ],
  async run(ctx, a) {
    if (a.positionals.length) throw new UsageError(`unknown airgap command "${a.positionals[0]}" (on, off or status)`);
    return airgapCommand.subcommands!.find((c) => c.name === 'status')!.run!(ctx, a);
  },
};

export const remoteCommand: Command = {
  name: 'remote',
  summary: 'remote access over Tailscale',
  subcommands: [
    {
      name: 'on',
      summary: 'publish the box on your tailnet (tailscale serve)',
      maxPositionals: 0,
      options: { 'login-server': { type: 'string', value: '<url>', description: 'Headscale login server' } },
      async run(ctx, a) {
        const ls = str(a, 'login-server');
        const r = await ctx
          .client()
          .call('POST /system/remote', { body: { on: true, ...(ls ? { login_server: ls } : {}) } });
        if (ctx.json) ctx.printJson(r);
        else printRemote(ctx, r);
        return EXIT.ok;
      },
    },
    {
      name: 'off',
      summary: 'stop serving on the tailnet',
      maxPositionals: 0,
      async run(ctx) {
        const r = await ctx.client().call('POST /system/remote', { body: { on: false } });
        if (ctx.json) ctx.printJson(r);
        else printRemote(ctx, r);
        return EXIT.ok;
      },
    },
    {
      name: 'status',
      summary: 'Tailscale and LAN addresses, and the LAN CA fingerprint',
      maxPositionals: 0,
      async run(ctx) {
        const r = withLocalCa(ctx, await ctx.client().call('GET /system/remote'));
        if (ctx.json) ctx.printJson(r);
        else printRemote(ctx, r);
        return EXIT.ok;
      },
    },
  ],
};

export const backupCommand: Command = {
  name: 'backup',
  summary: 'take a backup now (database snapshot, adapters and vault)',
  maxPositionals: 0,
  description: 'Backups go to <data>/backups/ on the box (7 kept). Restore one with `ot restore`.',
  async run(ctx) {
    const r = await ctx.client().call('POST /system/backup', { timeoutMs: 600_000 });
    if (ctx.json) ctx.printJson({ ok: true, ...r });
    else ctx.out(`backup written: ${r.path} (${formatBytes(r.bytes)})`);
    return EXIT.ok;
  },
};

export const resetCommand: Command = {
  name: 'reset',
  summary: 'factory reset: wipe all data and restart into onboarding',
  maxPositionals: 0,
  description: 'Keeps the downloaded models unless --all. Asks you to type RESET unless --yes.',
  options: {
    all: { type: 'boolean', description: 'also delete the downloaded models' },
    yes: { type: 'boolean', short: 'y', description: 'do not ask for confirmation' },
  },
  async run(ctx, a) {
    const keep = !bool(a, 'all');
    const ok = await confirm(
      ctx,
      `This erases every conversation, memory, app and setting on the box${keep ? '' : ' and the models'}. Type RESET to continue: `,
      bool(a, 'yes'),
      'RESET',
    );
    if (!ok) return cancelled(ctx);
    await ctx.client().call('POST /system/factory-reset', { body: { keep_models: keep, confirm: 'RESET' } });
    if (ctx.json) ctx.printJson({ ok: true, keep_models: keep });
    else ctx.out('factory reset started; the box restarts into onboarding');
    return EXIT.ok;
  },
};

/** The update state for people: versions, download, the last update's outcome. */
function printUpdate(ctx: Ctx, u: UpdateInfo): void {
  ctx.out(`current ${u.current}${u.latest ? `, latest ${u.latest}` : ''}${u.available ? ' (update available)' : ''}`);
  if (u.checked_at) ctx.out(`checked ${formatTime(u.checked_at)}`);
  if (u.downloading)
    ctx.out(
      `downloading ${u.downloading_version ?? u.latest ?? 'the release'}${u.apply_after_download ? '; it installs when verified' : ''}`,
    );
  else if (u.available)
    ctx.out(u.downloaded ? 'downloaded: run `ot update apply` to install it' : 'not downloaded yet');
  if (u.download_error) ctx.out(`last download: ${u.download_error}`);
  if (!u.enabled) ctx.out('automatic checks are off (Settings → Privacy); `ot update check` still asks');
  const last = u.last_result;
  if (last) {
    const when = formatTime(last.finished_at);
    if (last.ok) ctx.out(`last update: ${last.from} → ${last.to}, done ${when}`);
    else
      ctx.out(
        `last update: ${last.from} → ${last.to} failed ${when} and was rolled back to ${last.from}${last.error ? `: ${last.error}` : ''}`,
      );
    if (last.dream_doctor === 'failed') ctx.out('  Dream check after the update failed: run `ot dream doctor`');
  }
  if (u.available && u.notes) ctx.out(`\n${u.notes}`);
}

export const updateCommand: Command = {
  name: 'update',
  summary: 'check for, download and apply a signed release update',
  subcommands: [
    {
      name: 'check',
      summary: 'ask for the latest release now (even with automatic checks off)',
      maxPositionals: 0,
      description:
        'Contacts GitHub Releases through core (never in air-gap mode). Use `ot update status` to read the last result without asking.',
      async run(ctx) {
        const client = ctx.client();
        let u: UpdateInfo;
        try {
          u = await client.call('POST /system/updates/check', { timeoutMs: 120_000 });
        } catch (err) {
          // An older core has no forced check: show what it knows.
          if (!(err instanceof ApiCallError && err.status === 404)) throw err;
          u = await client.call('GET /system/updates');
        }
        if (ctx.json) ctx.printJson(u);
        else printUpdate(ctx, u);
        return EXIT.ok;
      },
    },
    {
      name: 'status',
      summary: 'what the last check found, the download and the last update’s outcome',
      maxPositionals: 0,
      async run(ctx) {
        const u = await ctx.client().call('GET /system/updates');
        if (ctx.json) ctx.printJson(u);
        else printUpdate(ctx, u);
        return EXIT.ok;
      },
    },
    {
      name: 'download',
      summary: 'download and stage the latest release in the background',
      maxPositionals: 0,
      async run(ctx) {
        const u = await ctx.client().call('POST /system/updates/download');
        if (ctx.json) ctx.printJson(u);
        else
          ctx.out(
            u.downloaded
              ? `${u.latest} is already downloaded: run \`ot update apply\``
              : `downloading ${u.downloading_version ?? u.latest}; see \`ot update status\``,
          );
        return EXIT.ok;
      },
    },
    {
      name: 'apply',
      summary: 'install the latest release (downloads it first if needed; rolls back on failure)',
      maxPositionals: 0,
      options: { yes: { type: 'boolean', short: 'y', description: 'do not ask for confirmation' } },
      async run(ctx, a) {
        if (!(await confirm(ctx, 'Apply the update now? Core restarts. [y/N] ', bool(a, 'yes')))) return cancelled(ctx);
        const u = await ctx.client().call('POST /system/updates/apply');
        if (ctx.json) ctx.printJson(u);
        else if (u.downloading)
          ctx.out(`downloading ${u.downloading_version ?? u.latest}; it installs when verified and core restarts`);
        else ctx.out(`updating to ${u.latest ?? 'the latest release'}; core restarts when done`);
        return EXIT.ok;
      },
    },
  ],
  async run(ctx, a) {
    if (a.positionals.length)
      throw new UsageError(`unknown update command "${a.positionals[0]}" (check, status, download or apply)`);
    return updateCommand.subcommands![0]!.run!(ctx, a);
  },
};

export const logsCommand: Command = {
  name: 'logs',
  summary: "tail a unit's log (core by default)",
  maxPositionals: 0,
  options: {
    unit: {
      type: 'string',
      value: '<unit>',
      description: 'opentruffle-core (default), ot-llm-core, ot-llm-embed, ot-gufo, …',
    },
    tail: { type: 'string', value: '<n>', description: 'lines (default 200, max 5000)' },
  },
  async run(ctx, a) {
    const unit = str(a, 'unit');
    const r = await ctx.client().call('GET /system/logs', {
      query: { tail: intOption(a, 'tail', { min: 1, max: 5000 }) ?? 200, ...(unit ? { unit } : {}) },
    });
    if (ctx.json) ctx.printJson(r);
    else for (const l of r.lines) ctx.out(l);
    return EXIT.ok;
  },
};

export const settingsCommand: Command = {
  name: 'settings',
  summary: 'read or change settings',
  subcommands: [
    {
      name: 'get',
      summary: 'all settings, or one key',
      usage: '[<key>]',
      maxPositionals: 1,
      async run(ctx, a) {
        const all = await ctx.client().call('GET /settings');
        const key = a.positionals[0];
        if (key && !SETTINGS_KEYS.includes(key as SettingsKey)) throw new UsageError(`unknown setting "${key}"`);
        ctx.printJson(key ? all[key as SettingsKey] : all);
        return EXIT.ok;
      },
    },
    {
      name: 'set',
      summary: 'set one key to a JSON value (strings may be bare)',
      usage: '<key> <value>',
      maxPositionals: 2,
      description: `Examples:
  ot settings set timezone Europe/Berlin
  ot settings set quiet_hours '{"enabled":true,"start":"22:30","end":"07:00"}'`,
      async run(ctx, a) {
        const key = requirePositional(a, 0, 'key');
        const raw = requirePositional(a, 1, 'value');
        if (!SETTINGS_KEYS.includes(key as SettingsKey)) throw new UsageError(`unknown setting "${key}"`);
        let value: unknown;
        try {
          value = JSON.parse(raw);
        } catch {
          value = raw;
        }
        const all = await ctx.client().call('PUT /settings', { body: { [key]: value } });
        ctx.printJson(all[key as SettingsKey]);
        return EXIT.ok;
      },
    },
  ],
};

export const keysCommand: Command = {
  name: 'keys',
  summary: 'API keys for agents, the OpenAI-compatible API, MCP and Shortcuts',
  subcommands: [
    {
      name: 'list',
      summary: 'API keys (never the secrets)',
      maxPositionals: 0,
      async run(ctx) {
        const { keys } = await ctx.client().call('GET /api-keys');
        if (ctx.json) ctx.printJson({ keys });
        else
          ctx.out(
            table(
              keys.map((k) => [
                k.id,
                k.label,
                k.scopes.join(','),
                `${k.prefix}…`,
                formatTime(k.last_used_at),
                k.revoked_at ? 'revoked' : '',
              ]),
              ['ID', 'LABEL', 'SCOPES', 'PREFIX', 'LAST USED', ''],
            ),
          );
        return EXIT.ok;
      },
    },
    {
      name: 'create',
      summary: 'create a key (printed once)',
      usage: '<label...>',
      options: {
        scope: {
          type: 'string',
          multiple: true,
          value: '<scope>',
          description: `${ApiKeyScope.options.join(', ')} (default: infer, mcp)`,
        },
      },
      async run(ctx, a) {
        const label = a.positionals.join(' ').trim();
        if (!label) throw new UsageError('missing label');
        const scopes = list(a, 'scope');
        for (const s of scopes) if (!ApiKeyScope.safeParse(s).success) throw new UsageError(`unknown scope "${s}"`);
        const k = await ctx.client().call('POST /api-keys', {
          body: { label, scopes: (scopes.length ? scopes : ['infer', 'mcp']) as ApiKeyScope[] },
        });
        if (ctx.json) ctx.printJson(k);
        else {
          ctx.out(k.key);
          ctx.err(`created ${k.id} (${k.scopes.join(', ')}); this is the only time the key is shown`);
        }
        return EXIT.ok;
      },
    },
    {
      name: 'revoke',
      summary: 'revoke a key',
      usage: '<key-id>',
      maxPositionals: 1,
      async run(ctx, a) {
        await ctx.client().call('DELETE /api-keys/:id', { params: { id: requirePositional(a, 0, 'key id') } });
        if (ctx.json) ctx.printJson({ ok: true });
        else ctx.out('revoked');
        return EXIT.ok;
      },
    },
  ],
};

const clearOther: Command = {
  name: 'clear-other',
  summary: 'sign out every other device (passkeys and API keys stay)',
  maxPositionals: 0,
  options: { yes: { type: 'boolean', short: 'y', description: 'do not ask for confirmation' } },
  async run(ctx, a) {
    const client = ctx.client();
    const { devices } = await client.call('GET /devices');
    const others = devices.filter((d) => !d.current);
    if (!others.length) {
      if (ctx.json) ctx.printJson({ ok: true, removed: [] });
      else ctx.out('no other devices');
      return EXIT.ok;
    }
    if (
      !(await confirm(
        ctx,
        `Sign out ${others.length} device(s): ${others.map((d) => d.name).join(', ')}? [y/N] `,
        bool(a, 'yes'),
      ))
    ) {
      return cancelled(ctx);
    }
    for (const d of others) await client.call('DELETE /devices/:id', { params: { id: d.id } });
    if (ctx.json) ctx.printJson({ ok: true, removed: others.map((d) => d.id) });
    else ctx.out(`signed out ${others.length} device(s)`);
    return EXIT.ok;
  },
};

export const devicesCommand: Command = {
  name: 'devices',
  aliases: ['users'],
  summary: 'signed-in devices',
  subcommands: [
    {
      name: 'list',
      summary: 'devices with a session',
      maxPositionals: 0,
      async run(ctx) {
        const { devices } = await ctx.client().call('GET /devices');
        if (ctx.json) ctx.printJson({ devices });
        else
          ctx.out(
            table(
              devices.map((d) => [
                d.id,
                d.name,
                d.has_push ? 'push' : '',
                formatTime(d.last_seen_at),
                d.current ? '(this)' : '',
              ]),
              ['ID', 'NAME', 'PUSH', 'LAST SEEN', ''],
            ),
          );
        return EXIT.ok;
      },
    },
    {
      name: 'remove',
      summary: 'sign a device out',
      usage: '<device-id>',
      maxPositionals: 1,
      async run(ctx, a) {
        await ctx.client().call('DELETE /devices/:id', { params: { id: requirePositional(a, 0, 'device id') } });
        if (ctx.json) ctx.printJson({ ok: true });
        else ctx.out('removed');
        return EXIT.ok;
      },
    },
    clearOther,
  ],
};
