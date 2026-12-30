/**
 * The deploy files must agree with the shared contracts (spec §2.2–§2.4, §8.2
 * chunk 15): the engine Quadlets run what the launch environment says, the
 * installer's launch environment generator (deploy/lib/engines.sh) writes what
 * core's inference supervisor writes, the packaged defaults are the §2.4
 * command lines, and the ports, paths, unit names and opentruffle.toml match
 * packages/shared.
 */
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CommandRunner,
  coreEngineArgs,
  createSupervisorControl,
  embedEngineArgs,
  MAX_DRAFT_REPO,
  MAX_MODEL_DIR,
  MAX_REPO,
  TURBO_DRAFT_FILE,
  TURBO_DRAFT_REPO,
} from '@opentruffle/inference';
import { nullLogger, parseConfig, systemClock } from '@opentruffle/kernel';
import {
  CORE_ENGINE_DEFAULTS,
  DATA_SUBDIRS,
  EMBED_ENGINE_DEFAULTS,
  type EngineProfile,
  EngineUnit,
  type ModelFile,
  type ModelManifest,
  OtConfig,
  type OtConfigInput,
  PATHS,
  PORTS,
  RERANK_ENGINE_DEFAULTS,
  SLOT_COUNT,
} from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

/**
 * Parse an EnvironmentFile the way systemd does for the values these files
 * use: KEY=value lines, comments skipped, one level of double quotes removed
 * with backslash escapes resolved.
 */
function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2]!;
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    env[m[1]!] = v;
  }
  return env;
}

/**
 * Split a value into words like systemd does for a bare `$VAR` on an Exec line
 * (extract_first_word with EXTRACT_UNQUOTE | EXTRACT_RELAX): whitespace
 * separates words, single and double quotes group, a backslash takes the next
 * character literally.
 */
function systemdSplit(value: string): string[] {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: string | null = null;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === '\\' && i + 1 < value.length) {
      word += value[++i];
      inWord = true;
    } else if (quote) {
      if (c === quote) quote = null;
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (quote) throw new Error(`unterminated quote in ${value}`);
  if (inWord) words.push(word);
  return words;
}

/** Expand an Exec= line the way systemd does for ExecStart (`$VAR` split, `${VAR}` one word). */
function expandExec(exec: string, env: Record<string, string>): string[] {
  const words: string[] = [];
  for (const token of exec.split(/\s+/).filter(Boolean)) {
    const bare = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(token);
    if (bare) {
      const value = env[bare[1]!];
      if (value === undefined) throw new Error(`unset variable ${bare[1]}`);
      words.push(...systemdSplit(value));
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
  const args = exec ? expandExec(exec, env) : [];
  return { unit, env, container, exec, args, flags: flagMap(args) };
}

function bash(script: string, env: Record<string, string> = {}): string {
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', cwd: deployDir, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`bash failed (${r.status}): ${r.stderr}`);
  return r.stdout;
}

const CORE_DIR = 'core/Qwen4-35B-A3B';
const Q6_MODEL = `/models/${CORE_DIR}/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf`;
const MMPROJ = `/models/${CORE_DIR}/mmproj-BF16.gguf`;

describe('ot-llm-core quadlet and llama-core.env', () => {
  const core = engine('ot-llm-core.container', 'llama-core.env');

  it('runs the launch environment command line', () => {
    expect(core.container.Exec).toEqual(['$OT_ENGINE_ARGS']);
  });

  it('defaults to coreEngineArgs() for the standard profile', () => {
    expect(core.args).toEqual(coreEngineArgs({ modelPath: Q6_MODEL, mmprojPath: MMPROJ }));
    expect(core.env.OT_LORA_ARGS).toBe('');
    expect(core.env.OT_LORA_SCALES).toBe('');
  });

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
    const constants = bash(
      'source lib/common.sh; source lib/engines.sh; printf "%s\\n" "$OT_CORE_CTX_TOTAL" "$OT_CORE_CTX_TOTAL_REDUCED" "$OT_CORE_KV_BUDGET_BYTES"',
    );
    expect(constants.trim().split('\n').map(Number)).toEqual([
      CORE_ENGINE_DEFAULTS.ctxTotal,
      CORE_ENGINE_DEFAULTS.ctxTotalReduced,
      CORE_ENGINE_DEFAULTS.kvBudgetBytes,
    ]);
  });

  it('passes the fixed §2.4 flags', () => {
    expect(core.flags.get('-ot')).toBe('per_layer_token_embd=CPU');
    expect(core.flags.get('-ngl')).toBe('999');
    expect(core.flags.get('-fa')).toBe('on');
    expect(core.flags.get('--spec-type')).toBe('draft-mtp');
    expect(core.flags.get('--load-mode')).toBe('none');
    for (const f of ['--jinja', '--metrics', '--slots']) expect(core.flags.get(f)).toBe(true);
    expect(core.args).not.toContain('--embedding');
  });

  it('mounts models, adapters and the slot cache from the data dir', () => {
    expect(core.container.Volume).toEqual([
      `${PATHS.dataDir}/${DATA_SUBDIRS.models}:/models:ro`,
      `${PATHS.dataDir}/${DATA_SUBDIRS.adapters}:/adapters:ro`,
      `${PATHS.dataDir}/${DATA_SUBDIRS.slotCache}:/cache/slots`,
    ]);
    expect(core.flags.get('--slot-save-path')).toBe('/cache/slots');
  });

  it('loads the launch environment after the packaged defaults', () => {
    expect(core.unit.Service?.EnvironmentFile).toEqual([
      '%h/.config/opentruffle/engines/llama-core.env',
      `-${PATHS.dataDir}/engines/ot-llm-core.env`,
    ]);
  });

  it('has no profile marker condition and no boot autostart of its own', () => {
    expect(EngineUnit.options).toContain('ot-llm-core');
    expect(core.container.ContainerName).toEqual(['ot-llm-core']);
    expect(core.container.AddDevice).toEqual(['/dev/dri']);
    expect(core.container.GroupAdd).toEqual(['keep-groups']);
    expect(core.container.HealthCmd?.[0]).toContain(`http://127.0.0.1:${PORTS.llmCore}/health`);
    expect(Object.keys(core.unit.Unit ?? {}).filter((k) => k.startsWith('Condition'))).toEqual([]);
    expect(core.unit.Install).toBeUndefined();
    expect(core.container.Notify).toEqual(['healthy']);
    expect(core.unit.Service?.ExecStartPost).toEqual([
      `-${PATHS.optRoot}/current/deploy/lib/engines.sh record ot-llm-core`,
    ]);
  });
});

describe('ot-llm-embed quadlet and llama-embed.env', () => {
  const embed = engine('ot-llm-embed.container', 'llama-embed.env');

  it('runs the launch environment command line, defaulting to embedEngineArgs()', () => {
    expect(embed.container.Exec).toEqual(['$OT_ENGINE_ARGS']);
    expect(embed.args).toEqual(embedEngineArgs());
  });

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

  it('is the ot-llm-embed engine unit and starts at boot in every profile', () => {
    expect(EngineUnit.options).toContain('ot-llm-embed');
    expect(embed.container.ContainerName).toEqual(['ot-llm-embed']);
    expect(embed.container.Volume).toEqual([`${PATHS.dataDir}/${DATA_SUBDIRS.models}:/models:ro`]);
    expect(Object.keys(embed.unit.Unit ?? {}).filter((k) => k.startsWith('Condition'))).toEqual([]);
    expect(embed.unit.Install?.WantedBy).toEqual(['default.target']);
    expect(embed.unit.Service?.EnvironmentFile).toEqual([
      '%h/.config/opentruffle/engines/llama-embed.env',
      `-${PATHS.dataDir}/engines/ot-llm-embed.env`,
    ]);
  });
});

describe('ot-gufo quadlet, gufo.env and ot-gufo-serve', () => {
  const gufo = engine('ot-gufo.container', 'gufo.env');

  it('passes the OT_GUFO_* launch environment to the ot-gufo-serve entrypoint', () => {
    expect(gufo.container.Exec).toBeUndefined();
    expect(gufo.container.Entrypoint).toEqual(['/opt/gufo/bin/ot-gufo-serve']);
    expect(gufo.container.PodmanArgs).toEqual(['--env=OT_GUFO_*']);
    expect(gufo.unit.Service?.EnvironmentFile).toEqual([
      '%h/.config/opentruffle/engines/gufo.env',
      `-${PATHS.dataDir}/engines/ot-gufo.env`,
    ]);
    expect(read('containers/gufo.Containerfile')).toContain(
      'COPY --chmod=0755 deploy/engines/gufo-serve.sh /opt/gufo/bin/ot-gufo-serve',
    );
  });

  it('serves on the gufo port, loopback only, with the turbo defaults', () => {
    expect(gufo.container.PublishPort).toEqual([`127.0.0.1:${PORTS.gufo}:${PORTS.gufo}`]);
    expect(gufo.env.OT_GUFO_PORT).toBe(String(PORTS.gufo));
    expect(gufo.env.OT_GUFO_MODEL).toBe('qwen4-35b-a3b');
    expect(gufo.env.OT_GUFO_CONTEXT).toBe(String(CORE_ENGINE_DEFAULTS.ctxPerSlot));
    expect(gufo.env.OT_GUFO_MODEL_PATH).toBe(Q6_MODEL);
    expect(gufo.container.Volume).toContain(`${PATHS.dataDir}/${DATA_SUBDIRS.adapters}:/adapters:ro`);
  });

  it('has no profile marker condition and no boot autostart of its own', () => {
    expect(EngineUnit.options).toContain('ot-gufo');
    expect(gufo.container.ContainerName).toEqual(['ot-gufo']);
    expect(gufo.container.AddDevice).toEqual(['/dev/dri', '/dev/kfd']);
    expect(Object.keys(gufo.unit.Unit ?? {}).filter((k) => k.startsWith('Condition'))).toEqual([]);
    expect(gufo.unit.Install).toBeUndefined();
    expect(gufo.unit.Service?.ExecStartPost).toEqual([
      `-${PATHS.optRoot}/current/deploy/lib/engines.sh record ot-gufo`,
    ]);
  });
});

describe('ot-llm-rerank quadlet and llama-rerank.env', () => {
  const rerank = engine('ot-llm-rerank.container', 'llama-rerank.env');
  const model = `/models/rerank/${RERANK_ENGINE_DEFAULTS.filename}`;

  it('runs the §2.4 reranker command line with RERANK_ENGINE_DEFAULTS', () => {
    expect(rerank.container.Exec).toEqual(['$OT_ENGINE_ARGS']);
    expect(rerank.args).toEqual([
      '--host',
      '0.0.0.0',
      '--port',
      String(PORTS.llmRerank),
      '--alias',
      RERANK_ENGINE_DEFAULTS.alias,
      '-m',
      model,
      '--reranking',
      '--pooling',
      RERANK_ENGINE_DEFAULTS.pooling,
      '-ngl',
      '999',
      '-fa',
      'on',
      '-c',
      String(RERANK_ENGINE_DEFAULTS.ctx),
      '-np',
      String(RERANK_ENGINE_DEFAULTS.parallel),
      '-b',
      String(RERANK_ENGINE_DEFAULTS.batch),
      '-ub',
      String(RERANK_ENGINE_DEFAULTS.batch),
    ]);
  });

  it('the installer generates the same command line and model location', () => {
    const out = bash(
      'source lib/common.sh; source lib/engines.sh; ot_rerank_engine_args; printf "%s\\n" "$OT_RERANK_HF_REPO" "$OT_RERANK_FILE" "$OT_PORT_LLM_RERANK"',
    );
    const lines = out.trim().split('\n');
    expect(lines.slice(0, -3)).toEqual(rerank.args);
    expect(lines.slice(-3)).toEqual([
      RERANK_ENGINE_DEFAULTS.hfRepo,
      RERANK_ENGINE_DEFAULTS.filename,
      String(PORTS.llmRerank),
    ]);
  });

  it('serves on loopback only, from the llama-vulkan image, skipped until the model is there', () => {
    expect(rerank.container.ContainerName).toEqual(['ot-llm-rerank']);
    expect(rerank.container.Image).toEqual(['localhost/opentruffle/llama-vulkan:current']);
    expect(rerank.container.PublishPort).toEqual([`127.0.0.1:${PORTS.llmRerank}:${PORTS.llmRerank}`]);
    expect(rerank.container.Volume).toEqual([`${PATHS.dataDir}/${DATA_SUBDIRS.models}:/models:ro`]);
    expect(rerank.container.HealthCmd?.[0]).toContain(`http://127.0.0.1:${PORTS.llmRerank}/health`);
    expect(rerank.unit.Unit?.ConditionPathExists).toEqual([`${PATHS.dataDir}/${DATA_SUBDIRS.models}${model.slice(7)}`]);
    // Started per profile by the installer and opentruffle-engines.service, never on its own.
    expect(rerank.unit.Install).toBeUndefined();
    expect(rerank.unit.Service?.EnvironmentFile).toEqual(['%h/.config/opentruffle/engines/llama-rerank.env']);
  });

  it('the llama-vulkan image build checks the reranker flags', () => {
    const containerfile = read('containers/llama-vulkan.Containerfile');
    for (const f of ['--reranking', '--pooling']) expect(containerfile).toContain(f);
  });
});

// ---------------------------------------------------------------------------
// The supervisor's launch environment through the Quadlets, and the installer's
// generator against the supervisor's.
// ---------------------------------------------------------------------------

const Q6 = [
  'UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf',
  'UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00002-of-00002.gguf',
];
const Q4 = [
  'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf',
  'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf',
];
const MAX_SHARDS = [1, 2, 3, 4].map((i) => `UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-0000${i}-of-00004.gguf`);
const DRAFT = 'Qwen3.8-Flash-Next-DFlash2-Q4_K_M.gguf';

/** A manifest as the model registry writes it (shards deliberately out of order). */
function manifest(o: { max?: boolean; draft?: boolean; turboDraft?: boolean } = {}): ModelManifest {
  const file = (role: ModelFile['role'], repo: string, path: string, localDir: string): ModelFile => ({
    role,
    repo,
    revision: 'a'.repeat(40),
    path,
    local_path: `${localDir}/${path}`,
    sha256: 'b'.repeat(64),
    bytes: 1,
  });
  const files = [
    ...[...Q6, ...Q4].reverse().map((p) => file('core', 'unsloth/Qwen4-35B-A3B-GGUF', p, CORE_DIR)),
    file('mmproj', 'unsloth/Qwen4-35B-A3B-GGUF', 'mmproj-BF16.gguf', CORE_DIR),
    file('embed', EMBED_ENGINE_DEFAULTS.hfRepo, EMBED_ENGINE_DEFAULTS.filename, 'embed'),
  ];
  if (o.turboDraft) files.push(file('core', TURBO_DRAFT_REPO, TURBO_DRAFT_FILE, `${CORE_DIR}/draft`));
  if (o.max !== false) {
    for (const p of [...MAX_SHARDS].reverse()) files.push(file('max', MAX_REPO, p, MAX_MODEL_DIR));
    files.push(file('max', MAX_REPO, 'mmproj-BF16.gguf', MAX_MODEL_DIR));
    if (o.draft !== false) files.push(file('max', MAX_DRAFT_REPO, DRAFT, `${MAX_MODEL_DIR}/draft`));
  }
  return { version: 1, profile: 'standard', updated_at: 0, files };
}

/** `systemctl --user` that always succeeds; units are active once started. */
const okSystemctl: CommandRunner = async (_cmd, args) => {
  if (args[1] === 'show') return { code: 0, stdout: 'ActiveState=inactive\nLoadState=loaded\n', stderr: '' };
  return { code: 0, stdout: '', stderr: '' };
};

const healthy = { health: async () => ({ status: 'ok' as const, checked_at: 0 }), setAdapterScales: async () => {} };

describe('launch environment: supervisor, installer and Quadlets', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ot-launch-env-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const supervisor = (config: OtConfigInput, m: ModelManifest | null) =>
    createSupervisorControl({
      clock: systemClock,
      log: nullLogger,
      config: OtConfig.parse({ data_dir: dir, ...config }),
      run: okSystemctl,
      probes: { 'ot-llm-core': healthy, 'ot-llm-embed': healthy, 'ot-gufo': healthy },
      manifest: () => m,
      healthPollMs: 1,
      healthTimeoutMs: 1000,
    });

  /** What the container gets: packaged defaults, then the launch env file. */
  const unitEnv = (unit: string, packaged: string) => ({
    ...parseEnv(read(`engines/${packaged}`)),
    ...parseEnv(readFileSync(join(dir, 'engines', `${unit}.env`), 'utf8')),
  });

  /** The installer's generator (deploy/lib/engines.sh) for the same inputs. */
  const render = (unit: string, profile: EngineProfile, m: ModelManifest | null, toml = '', previous = '') => {
    const configFile = join(dir, 'opentruffle.toml');
    writeFileSync(configFile, toml);
    const r = spawnSync(
      'bash',
      [
        '-c',
        'source lib/common.sh; source lib/config.sh; source lib/engines.sh; ot_engine_launch_env_render "$@"',
        'render',
        unit,
        profile,
        m ? JSON.stringify(m) : '',
        previous,
      ],
      { encoding: 'utf8', cwd: deployDir, env: { ...process.env, OT_DATA: dir, OT_CONFIG_FILE: configFile } },
    );
    if (r.status !== 0) throw new Error(`render failed (${r.status}): ${r.stderr}`);
    return r.stdout;
  };

  it('core: the supervisor env file through Exec=$OT_ENGINE_ARGS is coreEngineArgs() for the profile quant', async () => {
    const sup = supervisor({ profile: 'lean' }, manifest());
    await sup.start('ot-llm-core');
    const env = unitEnv('ot-llm-core', 'llama-core.env');
    const exec = parseUnit(read('quadlets/ot-llm-core.container')).Container!.Exec![0]!;
    expect(expandExec(exec, env)).toEqual(
      coreEngineArgs({
        modelPath: `/models/${CORE_DIR}/${Q4[0]}`,
        mmprojPath: MMPROJ,
        ctxTotal: CORE_ENGINE_DEFAULTS.ctxTotal,
        parallel: CORE_ENGINE_DEFAULTS.parallel,
      }),
    );
  });

  it('core: Dream adapters written by restartCore reach llama-server, quoting included', async () => {
    const sup = supervisor({ profile: 'standard', engines: { ctx_total: 393216 } }, manifest());
    const active = join(dir, 'adapters', "it's A", 'adapter.gguf');
    const previous = join(dir, 'adapters', 'B', 'adapter.gguf');
    await sup.restartCore({ activePath: active, previousPath: previous });
    const env = unitEnv('ot-llm-core', 'llama-core.env');
    const args = expandExec('$OT_ENGINE_ARGS', env);
    expect(args.slice(-5)).toEqual([
      '--lora',
      "/adapters/it's A/adapter.gguf",
      '--lora',
      '/adapters/B/adapter.gguf',
      '--lora-init-without-apply',
    ]);
    expect(flagMap(args).get('-c')).toBe('393216');
    expect(flagMap(args).get('-m')).toBe(`/models/${CORE_DIR}/${Q6[0]}`);
    expect(env.OT_LORA_SCALES).toBe('0:1 1:0');
  });

  it('embed: the supervisor env file through Exec=$OT_ENGINE_ARGS is embedEngineArgs()', async () => {
    const sup = supervisor({}, manifest());
    await sup.start('ot-llm-embed');
    expect(expandExec('$OT_ENGINE_ARGS', unitEnv('ot-llm-embed', 'llama-embed.env'))).toEqual(embedEngineArgs());
  });

  const gufoServe = (env: Record<string, string>) => {
    const bin = mkdtempSync(join(tmpdir(), 'ot-gufo-bin-'));
    try {
      writeFileSync(join(bin, 'gufo'), '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n');
      chmodSync(join(bin, 'gufo'), 0o755);
      const r = spawnSync('sh', [`${deployDir}/engines/gufo-serve.sh`], {
        encoding: 'utf8',
        env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
      });
      if (r.status !== 0) throw new Error(`ot-gufo-serve failed (${r.status}): ${r.stderr}`);
      return r.stdout.split('\n').slice(0, -1);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  };

  it('gufo (max): the supervisor env file through ot-gufo-serve loads the max model, projector and drafter', async () => {
    const sup = supervisor({ profile: 'max' }, manifest());
    await sup.start('ot-gufo');
    expect(gufoServe(unitEnv('ot-gufo', 'gufo.env'))).toEqual([
      'serve',
      '--host',
      '0.0.0.0',
      '--port',
      String(PORTS.gufo),
      'llm',
      '--model',
      `/models/${MAX_MODEL_DIR}/${MAX_SHARDS[0]}`,
      '--served-model-name',
      'qwen3.8-flash-next',
      '--sessions',
      String(CORE_ENGINE_DEFAULTS.parallel),
      '--context',
      String(CORE_ENGINE_DEFAULTS.ctxPerSlot),
      '--mmproj',
      `/models/${MAX_MODEL_DIR}/mmproj-BF16.gguf`,
      '--dflash-model',
      `/models/${MAX_MODEL_DIR}/draft/${DRAFT}`,
      '--cache-disk',
      '/cache',
      '--max-request-bytes',
      '134217728',
    ]);
  });

  it('gufo (turbo): loads the core model, optional DFlash2 drafter, Dream LoRA and supervisor extras', async () => {
    const sup = supervisor({ profile: 'turbo' }, manifest({ turboDraft: true }));
    await sup.restartCore({ activePath: join(dir, 'adapters', 'A', 'adapter.gguf') });
    await sup.start('ot-gufo', { extra: ['--note', "a 'quoted' value"] });
    const argv = gufoServe(unitEnv('ot-gufo', 'gufo.env'));
    expect(argv[5]).toBe('llm');
    expect(argv.slice(6, 14)).toEqual([
      '--model',
      `/models/${CORE_DIR}/${Q6[0]}`,
      '--served-model-name',
      'qwen4-35b-a3b',
      '--sessions',
      String(CORE_ENGINE_DEFAULTS.parallel),
      '--context',
      String(CORE_ENGINE_DEFAULTS.ctxPerSlot),
    ]);
    expect(argv).toContain('--dflash-model');
    expect(argv[argv.indexOf('--dflash-model') + 1]).toBe(`/models/${CORE_DIR}/draft/${TURBO_DRAFT_FILE}`);
    expect(argv).toContain('--lora');
    expect(argv[argv.indexOf('--lora') + 1]).toBe('/adapters/A/adapter.gguf');
    expect(argv).toContain('--lora-init-without-apply');
    expect(argv.slice(-2)).toEqual(['--note', "a 'quoted' value"]);
  });

  it('ot-gufo-serve lists every flag it can pass for the image build check', () => {
    const r = spawnSync('sh', [`${deployDir}/engines/gufo-serve.sh`, '--flags'], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', OT_GUFO_ARGS: parseEnv(read('engines/gufo.env')).OT_GUFO_ARGS! },
    });
    expect(r.status).toBe(0);
    const flags = r.stdout.trim().split('\n');
    const used = gufoServe({
      ...parseEnv(read('engines/gufo.env')),
      OT_GUFO_DRAFT_PATH: '/models/d.gguf',
      OT_GUFO_LORA_ARGS: '--lora /adapters/a/adapter.gguf --lora-init-without-apply',
    }).filter((a) => a.startsWith('--'));
    for (const f of used) expect(flags, f).toContain(f);
  });

  const cases: [EngineUnit, EngineProfile, { max?: boolean; draft?: boolean; turboDraft?: boolean } | null][] = [
    ['ot-llm-core', 'standard', {}],
    ['ot-llm-core', 'lean', {}],
    ['ot-llm-core', 'turbo', {}],
    ['ot-llm-core', 'standard', null],
    ['ot-llm-embed', 'standard', {}],
    ['ot-gufo', 'turbo', {}],
    ['ot-gufo', 'turbo', { turboDraft: true }],
    ['ot-gufo', 'max', {}],
    ['ot-gufo', 'max', { draft: false }],
    ['ot-gufo', 'standard', {}],
    ['ot-gufo', 'max', null],
  ];
  for (const [unit, profile, m] of cases) {
    it(`installer == supervisor: ${unit} in ${profile}${m === null ? ' without a manifest' : m.draft === false ? ' without the drafter' : ''}`, () => {
      const man = m === null ? null : manifest(m);
      const sup = supervisor({ profile, engines: { ctx_total: 393216, parallel: 4 } }, man);
      const text = render(unit, profile, man, '[engines]\nctx_total = 393216\nparallel = 4\n');
      expect(text.startsWith('#')).toBe(true);
      expect(parseEnv(text)).toEqual(sup.launchEnv(unit));
    });
  }

  it('installer == supervisor: the adapters in the previous env file are kept', async () => {
    const sup = supervisor({ profile: 'standard' }, manifest());
    await sup.restartCore({ activePath: join(dir, 'adapters', 'A', 'adapter.gguf') });
    const previous = readFileSync(join(dir, 'engines', 'ot-llm-core.env'), 'utf8');
    const text = render('ot-llm-core', 'standard', manifest(), '', previous);
    expect(parseEnv(text)).toEqual(parseEnv(previous));
    expect(parseEnv(text).OT_LORA_ARGS).toBe('--lora /adapters/A/adapter.gguf --lora-init-without-apply');
  });

  it('installer: values are escaped for the EnvironmentFile and sorted like the supervisor', () => {
    const r = spawnSync(
      'bash',
      [
        '-c',
        'source lib/common.sh; source lib/engines.sh; ot_env_render "$@"',
        'render',
        'ZED',
        'x',
        'A',
        'a "b" $c \\d `e`',
      ],
      { encoding: 'utf8', cwd: deployDir },
    );
    expect(r.status, r.stderr).toBe(0);
    const text = r.stdout;
    expect(text.split('\n').filter((l) => !l.startsWith('#'))).toEqual([
      'A="a \\"b\\" \\$c \\\\d \\`e\\`"',
      'ZED="x"',
      '',
    ]);
    expect(parseEnv(text)).toEqual({ A: 'a "b" $c \\d `e`', ZED: 'x' });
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

  it('opentruffle-engines.service starts the recorded chat engine (and the reranker) at boot', () => {
    const unit = parseUnit(read('systemd/opentruffle-engines.service'));
    expect(unit.Service?.Type).toEqual(['oneshot']);
    expect(unit.Service?.ExecStart).toEqual([`${PATHS.optRoot}/current/deploy/lib/engines.sh boot`]);
    expect(unit.Install?.WantedBy).toEqual(['default.target']);
  });

  it('units and Quadlets point at executables that exist in the release', () => {
    const files = [
      ...readdirSync(`${deployDir}/systemd`)
        .filter((f) => f.endsWith('.service'))
        .map((f) => `systemd/${f}`),
      ...readdirSync(`${deployDir}/quadlets`)
        .filter((f) => f.endsWith('.container'))
        .map((f) => `quadlets/${f}`),
    ];
    let checked = 0;
    for (const rel of files) {
      const svc = parseUnit(read(rel)).Service ?? {};
      for (const line of [...(svc.ExecStart ?? []), ...(svc.ExecStartPre ?? []), ...(svc.ExecStartPost ?? [])]) {
        const bin = line.replace(/^[-@:+!]+/, '').split(/\s+/)[0]!;
        const prefix = `${PATHS.optRoot}/current/deploy/`;
        if (!bin.startsWith(prefix)) continue;
        const local = `${deployDir}/${bin.slice(prefix.length)}`;
        expect(existsSync(local), `${rel}: ${bin}`).toBe(true);
        accessSync(local, constants.X_OK);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(5);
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
  it('common.sh and engines.sh defaults match PATHS and PORTS', () => {
    const out = bash(
      'source lib/common.sh; source lib/engines.sh; printf "%s\\n" "$OT_OPT" "$OT_ETC" "$OT_DATA" "$OT_CONFIG_FILE" "$OT_VAULT_CRED" "$OT_PORT_CORE" "$OT_PORT_LAN" "$OT_PORT_LLM_CORE" "$OT_PORT_LLM_EMBED" "$OT_PORT_GUFO" "$OT_PORT_LLM_RERANK"',
    );
    expect(out.trim().split('\n')).toEqual([
      PATHS.optRoot,
      '/etc/opentruffle',
      PATHS.dataDir,
      PATHS.configFile,
      PATHS.vaultCred,
      String(PORTS.core),
      String(PORTS.lan),
      String(PORTS.llmCore),
      String(PORTS.llmEmbed),
      String(PORTS.gufo),
      String(PORTS.llmRerank),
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
  const trainer = (c: string) => `ghcr.io/opentruffle/dream-trainer@sha256:${c.repeat(64)}`;
  const toml = (script: string, input: string) => {
    const r = spawnSync('bash', ['-c', `source lib/common.sh; source lib/config.sh; ${script}`], {
      input,
      encoding: 'utf8',
      cwd: deployDir,
    });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };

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
    const cfg = parseConfig(render(`turbo false false 990 ${trainer('a')}`), 'install.sh');
    expect(cfg.profile).toBe('turbo');
    expect(cfg.lan.enabled).toBe(false);
    expect(cfg.dream.enabled).toBe(false);
    expect(cfg.dream.trainer_image).toBe(trainer('a'));
  });

  it('switching the profile rewrites only the root key', () => {
    const out = toml(`ot_toml_set_root_key profile '"max"'`, render('standard true "" 990'));
    const cfg = parseConfig(out, 'switched');
    expect(cfg.profile).toBe('max');
    expect(cfg.lan.port).toBe(PORTS.lan);
    expect(out.match(/^profile = /gm)).toHaveLength(1);
  });

  it('re-pinning the trainer image (update, rollback) rewrites [dream] trainer_image only', () => {
    const original = render(`standard true "" 990 ${trainer('a')}`);
    const out = toml(`ot_toml_set dream trainer_image '"${trainer('b')}"'`, original);
    const cfg = parseConfig(out, 'repinned');
    expect(cfg.dream.trainer_image).toBe(trainer('b'));
    expect(out.match(/^trainer_image = /gm)).toHaveLength(1);
    expect({ ...cfg, dream: { ...cfg.dream, trainer_image: trainer('a') } }).toEqual(parseConfig(original, 'original'));
  });

  it('a key missing from its table is added there, a missing table is appended', () => {
    const base = 'profile = "standard"\n\n[engines]\nparallel = 4\n\n[lan]\nenabled = true\n';
    const added = toml(`ot_toml_set engines ctx_total 393216`, base);
    const cfg = parseConfig(added, 'added');
    expect(cfg.engines.ctx_total).toBe(393216);
    expect(cfg.lan.enabled).toBe(true);
    const appended = toml(`ot_toml_set dream trainer_image '"${trainer('c')}"'`, base);
    expect(parseConfig(appended, 'appended').dream.trainer_image).toBe(trainer('c'));
  });
});
