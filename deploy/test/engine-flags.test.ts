/**
 * The deploy files must agree with the shared contracts (spec §2.2–§2.4, §8.2
 * chunk 15): every engine flag in the Quadlets and engine env files, the ports,
 * paths and unit names, and the opentruffle.toml the installer writes.
 * packages/shared/src/config.ts is the source of truth; chunk 1's engine-args
 * generator reads the same constants.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '@opentruffle/kernel';
import {
  CORE_ENGINE_DEFAULTS,
  DATA_SUBDIRS,
  EMBED_ENGINE_DEFAULTS,
  EngineUnit,
  OtConfig,
  PATHS,
  PORTS,
  SLOT_COUNT,
} from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';

const deployDir = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string) => readFileSync(`${deployDir}/${rel}`, 'utf8');

type Sections = Record<string, Record<string, string[]>>;

/** Parse a systemd/Quadlet unit file (with backslash continuations) into sections. */
function parseUnit(text: string): Sections {
  const joined = text.replace(/\\\n[ \t]*/g, ' ');
  const out: Sections = {};
  let section = '';
  for (const raw of joined.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = header[1]!;
      out[section] ??= {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    const sec: Record<string, string[]> = out[section] ?? {};
    out[section] = sec;
    const values = sec[key] ?? [];
    sec[key] = values;
    values.push(value);
  }
  return out;
}

/** Parse a KEY=value env file (systemd EnvironmentFile syntax, no expansion). */
function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) env[m[1]!] = m[2]!;
  }
  return env;
}

/**
 * Expand an Exec= line the way systemd does for ExecStart: `${VAR}` becomes one
 * word, bare `$VAR` is split on whitespace (zero words when empty).
 */
function expandExec(exec: string, env: Record<string, string>): string[] {
  const words: string[] = [];
  for (const token of exec.split(/\s+/).filter(Boolean)) {
    const bare = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(token);
    if (bare) {
      const value = env[bare[1]!];
      if (value === undefined) throw new Error(`unset variable ${bare[1]}`);
      words.push(...value.split(/\s+/).filter(Boolean));
      continue;
    }
    words.push(
      token.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
        const value = env[name];
        if (value === undefined) throw new Error(`unset variable ${name}`);
        return value;
      }),
    );
  }
  return words;
}

/** Map flags to their value (`true` for boolean flags). */
function flagMap(args: string[]): Map<string, string | true> {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('-')) continue;
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith('-')) {
      flags.set(a, next);
      i++;
    } else {
      flags.set(a, true);
    }
  }
  return flags;
}

function engine(quadlet: string, envFile: string) {
  const unit = parseUnit(read(`quadlets/${quadlet}`));
  const env = parseEnv(read(`engines/${envFile}`));
  const container = unit.Container ?? {};
  const exec = container.Exec?.[0] ?? '';
  const args = expandExec(exec, env);
  return { unit, env, container, args, flags: flagMap(args) };
}

function bash(script: string): string {
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', cwd: deployDir });
  if (r.status !== 0) throw new Error(`bash failed (${r.status}): ${r.stderr}`);
  return r.stdout;
}

describe('ot-llm-core quadlet and llama-core.env', () => {
  const core = engine('ot-llm-core.container', 'llama-core.env');

  it('listens on the core engine port on loopback only', () => {
    expect(core.flags.get('--port')).toBe(String(PORTS.llmCore));
    expect(core.flags.get('--host')).toBe('0.0.0.0'); // inside the container; published below
    expect(core.container.PublishPort).toEqual([`127.0.0.1:${PORTS.llmCore}:${PORTS.llmCore}`]);
  });

  it('uses CORE_ENGINE_DEFAULTS for every tunable', () => {
    expect(core.flags.get('--alias')).toBe(CORE_ENGINE_DEFAULTS.alias);
    expect(core.flags.get('-c')).toBe(String(CORE_ENGINE_DEFAULTS.ctxTotal));
    expect(core.flags.get('-np')).toBe(String(CORE_ENGINE_DEFAULTS.parallel));
    expect(core.flags.get('-b')).toBe(String(CORE_ENGINE_DEFAULTS.batch));
    expect(core.flags.get('-ub')).toBe(String(CORE_ENGINE_DEFAULTS.ubatch));
    expect(core.flags.get('--spec-draft-n-max')).toBe(String(CORE_ENGINE_DEFAULTS.specDraftNMax));
    expect(core.flags.get('--cache-reuse')).toBe(String(CORE_ENGINE_DEFAULTS.cacheReuse));
    expect(core.flags.get('--reasoning-format')).toBe(CORE_ENGINE_DEFAULTS.reasoningFormat);
  });

  it('runs one slot per SLOTS entry with the per-slot context the agent assumes', () => {
    expect(CORE_ENGINE_DEFAULTS.parallel).toBe(SLOT_COUNT);
    expect(Number(core.flags.get('-c')) / Number(core.flags.get('-np'))).toBe(CORE_ENGINE_DEFAULTS.ctxPerSlot);
  });

  it('documents the reduced context the install benchmark falls back to', () => {
    expect(read('engines/llama-core.env')).toContain(String(CORE_ENGINE_DEFAULTS.ctxTotalReduced));
  });

  it('passes the fixed §2.4 flags', () => {
    expect(core.flags.get('-ot')).toBe('per_layer_token_embd=CPU');
    expect(core.flags.get('-ngl')).toBe('999');
    expect(core.flags.get('-fa')).toBe('on');
    expect(core.flags.get('--spec-type')).toBe('draft-mtp');
    for (const f of ['--no-mmap', '--jinja', '--metrics', '--slots']) expect(core.flags.get(f)).toBe(true);
    expect(core.args).not.toContain('--embedding');
  });

  it('loads the §2.4 core model and vision projector', () => {
    expect(core.flags.get('-m')).toBe(
      '/models/core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf',
    );
    expect(core.flags.get('--mmproj')).toBe('/models/core/Qwen4-35B-A3B/mmproj-BF16.gguf');
  });

  it('mounts models, adapters and the slot cache from the data dir', () => {
    expect(core.container.Volume).toEqual([
      `${PATHS.dataDir}/${DATA_SUBDIRS.models}:/models:ro`,
      `${PATHS.dataDir}/${DATA_SUBDIRS.adapters}:/adapters:ro`,
      `${PATHS.dataDir}/${DATA_SUBDIRS.slotCache}:/cache/slots`,
    ]);
    expect(core.flags.get('--slot-save-path')).toBe('/cache/slots');
  });

  it('appends no LoRA flags until the supervisor writes OT_LORA_ARGS', () => {
    expect(core.env.OT_LORA_ARGS).toBe('');
    expect(core.args.some((a) => a.startsWith('--lora'))).toBe(false);
    const withLora = expandExec(core.container.Exec![0]!, {
      ...core.env,
      OT_LORA_ARGS: '--lora /adapters/a/adapter.gguf --lora /adapters/b/adapter.gguf --lora-init-without-apply',
    });
    expect(withLora.slice(-5)).toEqual([
      '--lora',
      '/adapters/a/adapter.gguf',
      '--lora',
      '/adapters/b/adapter.gguf',
      '--lora-init-without-apply',
    ]);
  });

  it('loads the runtime override env file after the packaged one', () => {
    expect(core.unit.Service?.EnvironmentFile).toEqual([
      '%h/.config/opentruffle/engines/llama-core.env',
      `-${PATHS.dataDir}/engines/ot-llm-core.env`,
    ]);
  });

  it('is the ot-llm-core engine unit with GPU access and a health check', () => {
    expect(EngineUnit.options).toContain('ot-llm-core');
    expect(core.container.ContainerName).toEqual(['ot-llm-core']);
    expect(core.container.AddDevice).toEqual(['/dev/dri']);
    expect(core.container.GroupAdd).toEqual(['keep-groups']);
    expect(core.container.HealthCmd?.[0]).toContain(`http://127.0.0.1:${PORTS.llmCore}/health`);
    expect(core.unit.Unit?.ConditionPathExists).toEqual([`!${PATHS.dataDir}/engines/ot-llm-core.disabled`]);
  });
});

describe('ot-llm-embed quadlet and llama-embed.env', () => {
  const embed = engine('ot-llm-embed.container', 'llama-embed.env');

  it('matches EMBED_ENGINE_DEFAULTS', () => {
    expect(embed.flags.get('--port')).toBe(String(PORTS.llmEmbed));
    expect(embed.container.PublishPort).toEqual([`127.0.0.1:${PORTS.llmEmbed}:${PORTS.llmEmbed}`]);
    expect(embed.flags.get('--alias')).toBe(EMBED_ENGINE_DEFAULTS.alias);
    expect(embed.flags.get('-m')).toBe(`/models/embed/${EMBED_ENGINE_DEFAULTS.filename}`);
    expect(embed.flags.get('--embedding')).toBe(true);
    expect(embed.flags.get('--pooling')).toBe(EMBED_ENGINE_DEFAULTS.pooling);
    expect(embed.flags.get('-c')).toBe(String(EMBED_ENGINE_DEFAULTS.ctx));
    expect(embed.flags.get('-np')).toBe(String(EMBED_ENGINE_DEFAULTS.parallel));
    expect(embed.flags.get('-b')).toBe(String(EMBED_ENGINE_DEFAULTS.batch));
    expect(embed.flags.get('-ub')).toBe(String(EMBED_ENGINE_DEFAULTS.batch));
    expect(embed.flags.get('-ngl')).toBe('999');
    expect(embed.flags.get('-fa')).toBe('on');
  });

  it('is the ot-llm-embed engine unit', () => {
    expect(EngineUnit.options).toContain('ot-llm-embed');
    expect(embed.container.ContainerName).toEqual(['ot-llm-embed']);
    expect(embed.container.Volume).toEqual([`${PATHS.dataDir}/${DATA_SUBDIRS.models}:/models:ro`]);
  });
});

describe('ot-gufo quadlet and gufo.env', () => {
  const gufo = engine('ot-gufo.container', 'gufo.env');

  it('serves the turbo model on the gufo port, loopback only', () => {
    expect(gufo.args[0]).toBe('serve');
    expect(gufo.flags.get('--port')).toBe(String(PORTS.gufo));
    expect(gufo.container.PublishPort).toEqual([`127.0.0.1:${PORTS.gufo}:${PORTS.gufo}`]);
    expect(gufo.flags.get('--model')).toBe('qwen4-35b-a3b');
    expect(gufo.env.OT_GUFO_MODEL_TURBO).toBe('qwen4-35b-a3b');
    expect(gufo.env.OT_GUFO_MODEL_MAX).toBe('qwen3.8-flash-next');
  });

  it('is the ot-gufo engine unit and only starts when its profile marker exists', () => {
    expect(EngineUnit.options).toContain('ot-gufo');
    expect(gufo.container.ContainerName).toEqual(['ot-gufo']);
    expect(gufo.container.AddDevice).toEqual(['/dev/dri', '/dev/kfd']);
    expect(gufo.unit.Unit?.ConditionPathExists).toEqual([`${PATHS.dataDir}/engines/ot-gufo.enabled`]);
  });
});

describe('other units', () => {
  it('every Quadlet for an EngineUnit names its container after the unit', () => {
    for (const unit of EngineUnit.options) {
      const file = `${deployDir}/quadlets/${unit}.container`;
      if (!existsSync(file)) continue; // ot-searxng / ot-browser ship with other chunks
      expect(parseUnit(readFileSync(file, 'utf8')).Container?.ContainerName).toEqual([unit]);
    }
  });

  it('ot-apps.network is the podman network core expects', () => {
    const net = parseUnit(read('quadlets/ot-apps.network')).Network ?? {};
    expect(net.NetworkName).toEqual([OtConfig.parse({}).podman.apps_network]);
    expect(net.Subnet).toEqual(['10.89.0.0/24']);
  });

  it('opentruffle-core.service runs the release with the shared config and vault paths', () => {
    const svc = parseUnit(read('systemd/opentruffle-core.service')).Service ?? {};
    expect(svc.ExecStart).toEqual([
      `${PATHS.optRoot}/node/bin/node --enable-source-maps ${PATHS.optRoot}/current/server/main.js`,
    ]);
    expect(svc.Environment?.[0]).toContain(`OT_CONFIG=${PATHS.configFile}`);
    expect(svc.LoadCredentialEncrypted).toContain(`vault:${PATHS.vaultCred}`);
    expect(svc.MemoryMax).toEqual(['12G']);
  });

  it('root units point at executables that exist in the release', () => {
    for (const name of readdirSync(`${deployDir}/systemd`).filter((f) => f.endsWith('.service'))) {
      const svc = parseUnit(read(`systemd/${name}`)).Service ?? {};
      for (const line of [...(svc.ExecStart ?? []), ...(svc.ExecStartPre ?? [])]) {
        const bin = line.replace(/^[-@:+!]+/, '').split(/\s+/)[0]!;
        const prefix = `${PATHS.optRoot}/current/deploy/`;
        if (!bin.startsWith(prefix)) continue;
        const local = `${deployDir}/${bin.slice(prefix.length)}`;
        expect(existsSync(local), `${name}: ${bin}`).toBe(true);
        accessSync(local, constants.X_OK);
      }
    }
  });

  it('the polkit rule only names units that are shipped', () => {
    const rules = read('polkit/50-opentruffle.rules');
    const names = [...rules.matchAll(/'(opentruffle-[a-z@-]+\.service)'/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const template = name.replace(/@[^.]+\.service$/, '@.service');
      expect(existsSync(`${deployDir}/systemd/${template}`), name).toBe(true);
    }
  });

  it('the air-gap table drops egress for the service user', () => {
    const nft = read('nftables/airgap.nft');
    expect(nft).toContain('table inet opentruffle_airgap {');
    expect(nft).toContain('meta skuid "opentruffle" counter name "drops" drop');
    expect(nft).toMatch(/type filter hook output priority 0; policy accept;/);
  });
});

describe('installer constants', () => {
  it('common.sh defaults match PATHS and PORTS', () => {
    const out = bash(
      'source lib/common.sh; printf "%s\\n" "$OT_OPT" "$OT_ETC" "$OT_DATA" "$OT_CONFIG_FILE" "$OT_VAULT_CRED" "$OT_PORT_CORE" "$OT_PORT_LAN"',
    );
    expect(out.trim().split('\n')).toEqual([
      PATHS.optRoot,
      '/etc/opentruffle',
      PATHS.dataDir,
      PATHS.configFile,
      PATHS.vaultCred,
      String(PORTS.core),
      String(PORTS.lan),
    ]);
  });

  it('the installer creates every data subdirectory core expects', () => {
    const listAll = ['"$', '{OT_DATA_SUBDIRS[@]}"'].join('');
    const dirs = bash(`source lib/common.sh; source lib/user.sh; printf "%s\\n" ${listAll}`).trim().split('\n');
    for (const rel of Object.values(DATA_SUBDIRS)) {
      const dir = /\.[a-z]+$/.test(rel) ? rel.slice(0, rel.lastIndexOf('/')) : rel;
      expect(dirs, rel).toContain(dir);
    }
  });

  it('pins the Node version from .nvmrc', () => {
    const versions = parseEnv(read('engines/versions.env'));
    const nvmrc = readFileSync(fileURLToPath(new URL('../../.nvmrc', import.meta.url)), 'utf8').trim();
    expect(versions.OT_NODE_VERSION).toBe(nvmrc);
    expect(versions.OT_TAILSCALE_VERSION).toBe('1.106.4');
  });
});

describe('generated opentruffle.toml', () => {
  const render = (args: string) =>
    bash(`OT_DATA=${PATHS.dataDir}; source lib/common.sh; source lib/config.sh; ot_render_toml ${args}`);

  it('parses with the kernel config loader and keeps the defaults core expects', () => {
    const cfg = parseConfig(render('standard true "" 990'), 'install.sh');
    const defaults = OtConfig.parse({});
    expect(cfg.profile).toBe('standard');
    expect(cfg.data_dir).toBe(PATHS.dataDir);
    expect(cfg.server).toEqual({ ...defaults.server, host: '127.0.0.1', port: PORTS.core });
    expect(cfg.lan).toEqual({
      enabled: true,
      port: PORTS.lan,
      hostname: 'opentruffle.local',
      cert_file: '/etc/opentruffle/tls/server.crt',
      key_file: '/etc/opentruffle/tls/server.key',
    });
    expect(cfg.engines).toEqual(defaults.engines);
    expect(cfg.dream).toEqual(defaults.dream);
    expect(cfg.podman).toEqual({ socket: '/run/user/990/podman/podman.sock', apps_network: 'ot-apps' });
    expect(cfg.updates).toEqual({ check: false, channel: 'stable' });
  });

  it('carries --no-dream, --no-lan, the profile and the pinned trainer image', () => {
    const trainer = `ghcr.io/opentruffle/dream-trainer@sha256:${'a'.repeat(64)}`;
    const cfg = parseConfig(render(`turbo false false 990 ${trainer}`), 'install.sh');
    expect(cfg.profile).toBe('turbo');
    expect(cfg.lan.enabled).toBe(false);
    expect(cfg.dream.enabled).toBe(false);
    expect(cfg.dream.trainer_image).toBe(trainer);
  });

  it('switching the profile rewrites only the root key', () => {
    const original = render('standard true "" 990');
    const r = spawnSync(
      'bash',
      ['-c', 'source lib/common.sh; source lib/config.sh; ot_toml_set_root_key profile \'"max"\''],
      {
        input: original,
        encoding: 'utf8',
        cwd: deployDir,
      },
    );
    expect(r.status).toBe(0);
    const cfg = parseConfig(r.stdout, 'switched');
    expect(cfg.profile).toBe('max');
    expect(cfg.lan.port).toBe(PORTS.lan);
    expect(r.stdout.match(/^profile = /gm)).toHaveLength(1);
  });
});
