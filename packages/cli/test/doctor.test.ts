import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMockLlm, type MockLlmServerHandle } from '@opentruffle/mock-llm';
import type { ModelManifest } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { BenchmarkFile, DoctorReport } from '../src/commands/doctor.js';
import { parseLlamaBuffers } from '../src/commands/engine-bench.js';
import type { RegistryFactory } from '../src/commands/models.js';
import { EXIT } from '../src/exit.js';
import { type FakeCore, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

const MIB = 1024 * 1024;
const LLAMA_LOG = `old start
build: 5000 (aaaa) with cc
llama_kv_cache: Vulkan0 KV buffer size = 99999.00 MiB
build: 6123 (abc123) with cc for x86_64
llama_model_loader: loaded meta data with 40 key-value pairs
llama_kv_cache: Vulkan0 KV buffer size = 8192.00 MiB
llama_context: Vulkan0 compute buffer size = 1024.00 MiB
llama_context: Vulkan_Host compute buffer size = 64.00 MiB
llama_context: CPU compute buffer size = 12.00 MiB
`;

const manifest: ModelManifest = {
  version: 1,
  profile: 'standard',
  updated_at: 1,
  files: [
    {
      role: 'core',
      repo: 'r',
      revision: 'x',
      path: 'a.gguf',
      local_path: 'core/UD-Q6_K_XL/a.gguf',
      sha256: 'x',
      bytes: 10,
    },
    {
      role: 'mmproj',
      repo: 'r',
      revision: 'x',
      path: 'm.gguf',
      local_path: 'core/mmproj-BF16.gguf',
      sha256: 'x',
      bytes: 1,
    },
    { role: 'embed', repo: 'r', revision: 'x', path: 'e.gguf', local_path: 'embed/e.gguf', sha256: 'x', bytes: 1 },
  ],
};
const registry: RegistryFactory = async () => ({
  modelsDir: '/models',
  manifest: () => manifest,
  pull: async () => manifest,
  verify: async () => ({ ok: true, problems: [] }),
});

let core: FakeCore | undefined;
let llm: MockLlmServerHandle | undefined;
let t: TestEnv | undefined;
afterEach(async () => {
  await core?.close();
  await llm?.close();
  t?.cleanup();
  core = undefined;
  llm = undefined;
  t = undefined;
});

async function setup(o: { canaryArgs?: unknown; engines?: string; registry?: RegistryFactory } = {}) {
  llm = await createMockLlm({
    builtins: false,
    scenarios: [
      {
        name: 'any',
        steps: [{ text: 'The report covers maintenance, migration and planning. Risks were mitigated.' }],
      },
      {
        name: 'canary',
        match: { tool_names_include: 'add_numbers' },
        steps: [{ tool_call: { name: 'add_numbers', args: o.canaryArgs ?? { a: 17, b: 25 } } }],
      },
    ],
  }).listen({ port: 0 });
  core = await startFakeCore({
    handlers: {
      'GET /auth/status': () => ({ json: { setup_complete: false, authenticated: false, device_id: null } }),
    },
  });
  const port = new URL(core.url).port;
  t = testEnv({
    toml: `[server]\nhost = "127.0.0.1"\nport = ${port}\n\n[engines]\ncore_url = "${llm.url}"\nembed_url = "${llm.url}"\n${o.engines ?? ''}`,
    hooks: { modelRegistry: o.registry ?? registry },
    run: (cmd) =>
      cmd === 'journalctl'
        ? { code: 0, stdout: LLAMA_LOG, stderr: '' }
        : { code: 127, stdout: '', stderr: 'not found' },
  });
  return t;
}

describe('parseLlamaBuffers', () => {
  it('sums device KV and compute buffers after the last start, excluding host buffers', () => {
    const r = parseLlamaBuffers(LLAMA_LOG)!;
    expect(r.bytes).toBe((8192 + 1024) * MIB);
    expect(r.buffers.map((b) => b.device)).toEqual(['Vulkan0', 'Vulkan0']);
  });
  it('returns null without KV lines', () => {
    expect(parseLlamaBuffers('llama_context: Vulkan0 compute buffer size = 10.00 MiB')).toBeNull();
  });
});

describe('ot doctor', () => {
  it('checks the box against mock engines and writes doctor.json and benchmark.json', async () => {
    const t = await setup();
    const r = await ot(t, 'doctor', '--json');
    const report = r.json<DoctorReport>();
    const failed = report.checks.filter((c) => c.status === 'fail');
    expect(failed).toEqual([]);
    expect(r.code).toBe(EXIT.ok);
    expect(report.ok).toBe(true);
    expect(report.profile).toBe('standard');
    const names = report.checks.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'config',
        'data_dir',
        'models',
        'core',
        'engine ot-llm-core',
        'engine ot-llm-embed',
        'benchmark',
        'tool-call canary',
        'kv memory',
        'air-gap',
      ]),
    );

    const doctorFile = join(t.dir, 'data', 'doctor.json');
    const benchFile = join(t.dir, 'data', 'engines', 'benchmark.json');
    expect(report.files).toEqual({ doctor: doctorFile, benchmark: benchFile });
    expect(JSON.parse(readFileSync(doctorFile, 'utf8')).ok).toBe(true);
    const bench = JSON.parse(readFileSync(benchFile, 'utf8')) as BenchmarkFile;
    expect(bench.kv_compute_bytes).toBe((8192 + 1024) * MIB);
    expect(bench.kv_compute_method).toBe('engine_log');
    expect(bench.kv_budget_bytes).toBe(16 * 1024 ** 3);
    expect(bench.prefill_tok_s).toBeGreaterThan(0);
    expect(bench.decode_tok_s).toBeGreaterThan(0);
    expect(bench.speed_method).toBe('engine');
    expect(bench.engine_unit).toBe('ot-llm-core');
  });

  it('does not expect the default models when the engines run outside opentruffle', async () => {
    const voice = { ...manifest, files: [{ ...manifest.files[0]!, role: 'stt' as const, local_path: 'speech/p' }] };
    const only =
      (m: ModelManifest | null): RegistryFactory =>
      async (...a) => ({ ...(await registry(...a)), manifest: () => m });
    const models = async (m: ModelManifest | null, engines?: string) => {
      const t = await setup({ registry: only(m), ...(engines ? { engines } : {}) });
      const r = await ot(t, 'doctor', '--no-benchmark', '--json');
      const check = r.json<DoctorReport>().checks.find((c) => c.name === 'models');
      await core?.close();
      await llm?.close();
      t.cleanup();
      return check;
    };
    const external = 'supervisor = "none"\n';
    expect(await models(voice)).toMatchObject({ status: 'fail' });
    expect(await models(voice, external)).toMatchObject({ status: 'pass' });
    expect(await models(null, external)).toMatchObject({ status: 'warn' });
  });

  it('fails the canary when the engine calls the tool with wrong arguments (exit 1)', async () => {
    const t = await setup({ canaryArgs: { a: 1, b: 2 } });
    const r = await ot(t, 'doctor', '--no-benchmark', '--json');
    expect(r.code).toBe(EXIT.error);
    const report = r.json<DoctorReport>();
    expect(report.checks.find((c) => c.name === 'tool-call canary')).toMatchObject({ status: 'fail' });
    expect(report.checks.find((c) => c.name === 'benchmark')).toMatchObject({ status: 'skip' });
  });

  it('writes both files into --out-dir', async () => {
    const t = await setup();
    const out = join(t.dir, 'out');
    const r = await ot(t, 'doctor', '--out-dir', out);
    expect(r.code).toBe(0);
    expect(existsSync(join(out, 'doctor.json'))).toBe(true);
    expect(existsSync(join(out, 'benchmark.json'))).toBe(true);
    expect(existsSync(join(t.dir, 'data', 'doctor.json'))).toBe(false);
    expect(r.err).toMatch(/✓ benchmark/);
  });

  it('fails when the chat engine is down', async () => {
    const t = await setup();
    await llm!.close();
    llm = undefined;
    const r = await ot(t, 'doctor', '--json');
    expect(r.code).toBe(EXIT.error);
    expect(r.json<DoctorReport>().checks.find((c) => c.name === 'engine ot-llm-core')).toMatchObject({
      status: 'fail',
    });
  });

  it('reports media (ffmpeg) as warn when missing and pass when available', async () => {
    const t = await setup();
    const missing = await ot(t, 'doctor', '--no-benchmark', '--json');
    expect(missing.json<DoctorReport>().checks.find((c) => c.name === 'media (ffmpeg)')).toMatchObject({
      status: 'warn',
    });
    const prevRun = t.deps.run;
    t.deps.run = async (cmd, args, opts) =>
      cmd === 'ffmpeg'
        ? { code: 0, stdout: 'ffmpeg version 7.1 Copyright (c) 2000-2024\n', stderr: '' }
        : prevRun(cmd, args, opts);
    const present = await ot(t, 'doctor', '--no-benchmark', '--json');
    expect(present.json<DoctorReport>().checks.find((c) => c.name === 'media (ffmpeg)')).toMatchObject({
      status: 'pass',
      detail: 'ffmpeg version 7.1 Copyright (c) 2000-2024',
    });
  });
});
