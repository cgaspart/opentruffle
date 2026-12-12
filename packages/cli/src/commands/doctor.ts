import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  BenchmarkFile as BenchmarkFileSchema,
  CORE_ENGINE_DEFAULTS,
  type HostCheckStatus,
  type HostDoctorCheck,
  type HostDoctorReport,
  type OtConfig,
  type BenchmarkFile as SharedBenchmarkFile,
} from '@opentruffle/shared';
import { bool, type Command, str } from '../command.js';
import type { Ctx } from '../context.js';
import { CliError, EXIT, errorMessage, isAbortError } from '../exit.js';
import { activeProfile, airgapOn, enginesDir } from '../local.js';
import { formatBytes, rate } from '../output.js';
import {
  type BenchResult,
  gpuWeightBytes,
  parseLlamaBuffers,
  readGttUsed,
  runBenchmark,
  toolCallCanary,
} from './engine-bench.js';
import { registryFor } from './models.js';

/**
 * `ot doctor` (§6.1 step 12, "Benchmark and verify"): checks the box from the inside without
 * needing an account (it runs during install, before onboarding), measures the engines, and
 * writes two files:
 *
 * - `<data>/doctor.json`: every check (`DoctorReport`).
 * - `<data>/engines/benchmark.json`: prefill/decode baseline and `kv_compute_bytes`, which
 *   deploy/install.sh reads to lower the core context above the 16 GB budget.
 *
 * Exit 0 when nothing failed (warnings allowed), 1 otherwise.
 */

// The file formats are shared contracts (`@opentruffle/shared` system.ts): the installer and
// core read them.
export type CheckStatus = HostCheckStatus;
export type DoctorCheck = HostDoctorCheck;
export type BenchmarkFile = SharedBenchmarkFile;
export type DoctorReport = HostDoctorReport;

const GIB = 1024 ** 3;
const DISK_WARN_BYTES = 50 * GIB;
const DISK_FAIL_BYTES = 5 * GIB;

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

async function probe(
  fetchFn: typeof fetch,
  url: string,
  signal: AbortSignal,
): Promise<{ status: 'ok' | 'loading' | 'down'; detail: string }> {
  try {
    const r = await fetchFn(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    if (r.ok) return { status: 'ok', detail: `HTTP ${r.status}` };
    if (r.status === 503) return { status: 'loading', detail: 'loading (HTTP 503)' };
    return { status: 'down', detail: `HTTP ${r.status}` };
  } catch (err) {
    if (signal.aborted) throw err;
    return { status: 'down', detail: errorMessage((err as { cause?: unknown }).cause ?? err) };
  }
}

/** Engine log lines: the user journal of the unit, else `podman logs`. */
async function engineLog(ctx: Ctx, unit: string): Promise<string> {
  const args =
    ctx.deps.uid === 0
      ? [`_SYSTEMD_USER_UNIT=${unit}.service`, '-o', 'cat', '--no-pager', '-n', '20000']
      : ['--user', '-u', `${unit}.service`, '-o', 'cat', '--no-pager', '-n', '20000'];
  const j = await ctx.deps.run('journalctl', args, { timeoutMs: 60_000 });
  if (j.code === 0 && /buffer size/.test(j.stdout)) return j.stdout;
  const p = await ctx.deps.run('podman', ['logs', '--tail', '20000', unit], { timeoutMs: 60_000 });
  return `${p.stdout}\n${p.stderr}`;
}

/** `gufo serve --help` must know every flag ot-gufo-serve passes (§2.4). */
const GUFO_FLAG_CHECK = `set -a; [ -f /opt/gufo/opentruffle-gufo.env ] && . /opt/gufo/opentruffle-gufo.env; set +a
help=$(gufo serve --help 2>&1) || { echo "gufo serve --help failed: $help"; exit 3; }
missing=''
for f in $(/opt/gufo/bin/ot-gufo-serve --flags); do
  printf '%s\\n' "$help" | grep -Eq -- "(^|[[:space:],])$f([[:space:]=,]|$)" || missing="$missing $f"
done
[ -z "$missing" ] || { echo "flags unknown to gufo:$missing"; exit 1; }
echo ok`;

export async function runDoctor(ctx: Ctx, o: { benchmark: boolean; outDir?: string }): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => {
    checks.push(c);
    if (!ctx.json) {
      const mark = { pass: '✓', warn: '!', fail: '✗', skip: '-' }[c.status];
      ctx.err(`${mark} ${c.name.padEnd(18)} ${c.detail}`);
    }
  };
  const report: DoctorReport = {
    version: 1,
    ok: false,
    generated_at: ctx.deps.now(),
    host: ctx.deps.hostname,
    profile: null,
    data_dir: null,
    checks,
    benchmark: null,
    files: { doctor: null, benchmark: null },
  };

  let config: OtConfig;
  try {
    config = ctx.config();
    add({
      name: 'config',
      status: 'pass',
      detail: ctx.opts.config ?? ctx.env.OT_CONFIG ?? 'defaults or /etc/opentruffle/opentruffle.toml',
    });
  } catch (err) {
    add({ name: 'config', status: 'fail', detail: errorMessage(err) });
    return finish(ctx, report, o.outDir ?? null, null);
  }
  const { PROFILES, missingModelFiles } = await import('@opentruffle/inference');
  const profile = activeProfile(config);
  const spec = PROFILES[profile];
  report.profile = profile;
  report.data_dir = config.data_dir;

  // --- storage -------------------------------------------------------------------------------
  let writable = false;
  if (!existsSync(config.data_dir)) {
    add({ name: 'data_dir', status: 'fail', detail: `${config.data_dir} does not exist` });
  } else {
    try {
      accessSync(config.data_dir, constants.W_OK);
      writable = true;
      add({ name: 'data_dir', status: 'pass', detail: `${config.data_dir} is writable` });
    } catch {
      add({
        name: 'data_dir',
        status: o.outDir ? 'warn' : 'fail',
        detail: `${config.data_dir} is not writable by this user (run as opentruffle)`,
      });
    }
    try {
      const fs = statfsSync(config.data_dir);
      const free = Number(fs.bavail) * Number(fs.bsize);
      const status: CheckStatus = free < DISK_FAIL_BYTES ? 'fail' : free < DISK_WARN_BYTES ? 'warn' : 'pass';
      add({ name: 'disk', status, detail: `${formatBytes(free)} free`, data: { free_bytes: free } });
    } catch (err) {
      add({ name: 'disk', status: 'warn', detail: errorMessage(err) });
    }
  }

  // --- models --------------------------------------------------------------------------------
  let manifest = null;
  let modelsDir = join(config.data_dir, 'models');
  try {
    const registry = await registryFor(ctx);
    modelsDir = registry.modelsDir;
    manifest = registry.manifest();
    // Engines run outside opentruffle bring their own chat and embedding models; only the models
    // core loads itself (voice) come from this manifest.
    const external = config.engines.supervisor === 'none';
    const missing = external ? [] : missingModelFiles(manifest, profile);
    const verify = manifest ? await registry.verify({ quick: true }) : { ok: false, problems: [] };
    const pull = external ? 'ot models pull --only stt,vad,tts' : `ot models pull --profile ${profile}`;
    const problems = [...missing, ...verify.problems];
    add({
      name: 'models',
      status: problems.length ? 'fail' : manifest ? 'pass' : 'warn',
      detail: problems.length
        ? `${problems.slice(0, 3).join('; ')}${problems.length > 3 ? ` (+${problems.length - 3})` : ''} (run: ${pull})`
        : !external
          ? `${manifest?.files.length ?? 0} files present for ${profile}`
          : manifest
            ? `${manifest.files.length} files present; the engines bring their own chat and embedding models`
            : `no voice models (run: ${pull}); the engines bring their own chat and embedding models`,
      ...(problems.length ? { data: { problems } } : {}),
    });
  } catch (err) {
    add({ name: 'models', status: 'fail', detail: errorMessage(err) });
  }

  return ctx.deps.interrupts.scope(async (signal) => {
    const fetchFn = ctx.deps.fetch;
    // --- core and engines ----------------------------------------------------------------------
    const host = config.server.host === '0.0.0.0' || config.server.host === '::' ? '127.0.0.1' : config.server.host;
    const coreUrl = `http://${host.includes(':') ? `[${host}]` : host}:${config.server.port}`;
    const core = await probe(fetchFn, `${coreUrl}/api/auth/status`, signal);
    add({ name: 'core', status: core.status === 'ok' ? 'pass' : 'fail', detail: `${coreUrl}: ${core.detail}` });

    const chatUrl = spec.engine === 'gufo' ? config.engines.gufo_url : config.engines.core_url;
    const chat = await probe(fetchFn, `${chatUrl}/health`, signal);
    add({
      name: `engine ${spec.chatUnit}`,
      status: chat.status === 'ok' ? 'pass' : 'fail',
      detail: `${chatUrl}: ${chat.detail}`,
    });
    if (spec.units.includes('ot-llm-embed')) {
      const embed = await probe(fetchFn, `${config.engines.embed_url}/health`, signal);
      add({
        name: 'engine ot-llm-embed',
        status: embed.status === 'ok' ? 'pass' : 'fail',
        detail: `${config.engines.embed_url}: ${embed.detail}`,
      });
    }
    if (config.engines.rerank_url) {
      const rr = await probe(fetchFn, `${config.engines.rerank_url}/health`, signal);
      const expected = profile === 'standard' || profile === 'turbo';
      add({
        name: 'engine ot-llm-rerank',
        status: rr.status === 'ok' ? 'pass' : expected ? 'warn' : 'skip',
        detail:
          rr.status === 'ok'
            ? `${config.engines.rerank_url}: ${rr.detail}`
            : expected
              ? `${rr.detail}; retrieval falls back to RRF + MMR`
              : `off in the ${profile} profile`,
      });
    }

    if (spec.engine === 'gufo') {
      const r = await ctx.deps.run(
        'podman',
        ['run', '--rm', '--entrypoint', '/bin/sh', 'localhost/opentruffle/gufo:current', '-c', GUFO_FLAG_CHECK],
        { timeoutMs: 120_000 },
      );
      const out = `${r.stdout}${r.stderr}`.trim().split('\n').at(-1) ?? '';
      add({
        name: 'gufo flags',
        status: r.code === 0 ? 'pass' : r.code === 127 ? 'warn' : 'fail',
        detail:
          r.code === 0
            ? 'every flag ot-gufo-serve passes is known to gufo serve'
            : r.code === 127
              ? 'podman not found'
              : out,
      });
    }

    // --- measurements --------------------------------------------------------------------------
    let bench: BenchResult | null = null;
    const engineSignal = () => AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
    if (chat.status !== 'ok') {
      add({ name: 'benchmark', status: 'skip', detail: 'the chat engine is not healthy' });
    } else {
      if (o.benchmark) {
        try {
          bench = await runBenchmark(fetchFn, chatUrl, { signal: engineSignal(), now: ctx.deps.now });
          add({
            name: 'benchmark',
            status: bench.prefill_tok_s !== null && bench.decode_tok_s !== null ? 'pass' : 'warn',
            detail: `prefill ${rate(bench.prefill_tok_s)}, decode ${rate(bench.decode_tok_s)} (${bench.prompt_tokens ?? '?'} prompt tokens)`,
            data: bench,
          });
        } catch (err) {
          if (signal.aborted) throw err;
          add({ name: 'benchmark', status: 'fail', detail: errorMessage(err) });
        }
      } else {
        add({ name: 'benchmark', status: 'skip', detail: '--no-benchmark' });
      }
      try {
        const canary = await toolCallCanary(fetchFn, chatUrl, {
          signal: engineSignal(),
          ...(bench ? { model: bench.model } : {}),
        });
        add({ name: 'tool-call canary', status: canary.ok ? 'pass' : 'fail', detail: canary.detail });
      } catch (err) {
        if (signal.aborted) throw err;
        add({ name: 'tool-call canary', status: 'fail', detail: errorMessage(err) });
      }
    }

    let kv: { bytes: number; method: 'engine_log' | 'gtt_estimate'; data?: unknown } | null = null;
    if (spec.engine === 'llamacpp' && chat.status === 'ok') {
      const parsed = parseLlamaBuffers(await engineLog(ctx, 'ot-llm-core'));
      if (parsed) kv = { bytes: parsed.bytes, method: 'engine_log', data: parsed.buffers };
      else {
        const gtt = readGttUsed(ctx.deps.sysRoot);
        const weights = gpuWeightBytes(manifest, spec.coreQuant, modelsDir);
        if (gtt !== null && weights > 0 && gtt > weights) {
          kv = { bytes: gtt - weights, method: 'gtt_estimate', data: { gtt_used_bytes: gtt, weight_bytes: weights } };
        }
      }
      const budget = CORE_ENGINE_DEFAULTS.kvBudgetBytes;
      add(
        kv
          ? {
              name: 'kv memory',
              status: kv.bytes > budget ? 'warn' : 'pass',
              detail: `${formatBytes(kv.bytes)} KV + compute (${kv.method === 'engine_log' ? 'from the engine log' : 'GTT estimate'})${kv.bytes > budget ? `, above the ${formatBytes(budget)} budget: the installer lowers the context to ${CORE_ENGINE_DEFAULTS.ctxTotalReduced}` : ''}`,
              data: kv,
            }
          : {
              name: 'kv memory',
              status: 'warn',
              detail: 'no measurement (no llama.cpp buffer lines in the log, no GTT counters)',
            },
      );
    } else {
      add({
        name: 'kv memory',
        status: 'skip',
        detail: spec.engine === 'gufo' ? `not measured for Gufo (${profile})` : 'the chat engine is not healthy',
      });
    }

    // --- media (ffmpeg) ------------------------------------------------------------------------
    const ff = await ctx.deps.run('ffmpeg', ['-version'], { timeoutMs: 10_000 });
    if (ff.code === 0) {
      const first = ff.stdout.split('\n')[0]?.trim() || 'installed';
      add({ name: 'media (ffmpeg)', status: 'pass', detail: first });
    } else {
      add({
        name: 'media (ffmpeg)',
        status: 'warn',
        detail: 'ffmpeg not found on PATH; video captioning and iOS Safari MP4 dictation require it',
      });
    }

    // --- air-gap -------------------------------------------------------------------------------
    const marker = airgapOn(config);
    const statusFile = join(ctx.deps.sysRoot, 'run/opentruffle-airgap/status.json');
    let loaded: boolean | null = null;
    if (existsSync(statusFile)) {
      try {
        loaded = (JSON.parse(readFileSync(statusFile, 'utf8')) as { loaded?: boolean }).loaded === true;
      } catch {
        loaded = null;
      }
    }
    add({
      name: 'air-gap',
      status: marker && loaded === false ? 'fail' : 'pass',
      detail: marker ? (loaded === false ? 'on, but the nftables rules are not loaded' : 'on') : 'off',
    });

    if (bench || kv) {
      report.benchmark = {
        version: 1,
        measured_at: ctx.deps.now(),
        profile,
        engine_unit: spec.chatUnit,
        engine_url: chatUrl,
        model: bench?.model ?? null,
        prefill_tok_s: bench?.prefill_tok_s ?? null,
        decode_tok_s: bench?.decode_tok_s ?? null,
        ttft_ms: bench?.ttft_ms ?? null,
        prompt_tokens: bench?.prompt_tokens ?? null,
        completion_tokens: bench?.completion_tokens ?? null,
        speed_method: bench?.method ?? null,
        kv_compute_bytes: kv?.bytes ?? null,
        kv_compute_method: kv?.method ?? null,
        kv_budget_bytes: CORE_ENGINE_DEFAULTS.kvBudgetBytes,
        ctx_total: config.engines.ctx_total,
      };
    }
    return finish(ctx, report, o.outDir ?? (writable ? config.data_dir : null), o.outDir ? null : config.data_dir);
  });
}

function finish(ctx: Ctx, report: DoctorReport, outDir: string | null, dataDir: string | null): DoctorReport {
  report.ok = !report.checks.some((c) => c.status === 'fail');
  if (outDir) {
    try {
      const doctorFile = join(outDir, 'doctor.json');
      const benchFile = dataDir ? join(enginesDir(dataDir), 'benchmark.json') : join(outDir, 'benchmark.json');
      report.files = { doctor: doctorFile, benchmark: report.benchmark ? benchFile : null };
      // The installer and core parse it with the shared schema: never write a file they reject.
      if (report.benchmark) writeJsonAtomic(benchFile, BenchmarkFileSchema.parse(report.benchmark));
      writeJsonAtomic(doctorFile, report);
    } catch (err) {
      report.files = { doctor: null, benchmark: null };
      ctx.err(`! could not write the report: ${errorMessage(err)}`);
    }
  } else if (!ctx.json) {
    ctx.err('! no writable data directory: reports not saved (use --out-dir)');
  }
  return report;
}

export const doctorCommand: Command = {
  name: 'doctor',
  summary: 'check and benchmark the box (writes doctor.json and engines/benchmark.json)',
  maxPositionals: 0,
  description: `Runs on the box (as the opentruffle user) and needs no login: config, data directory, disk,
models, core, engine health, a prefill/decode benchmark, the KV + compute memory of the core
engine, a tool-call canary, Gufo's flags (turbo/max) and air-gap state.

Writes <data>/doctor.json and <data>/engines/benchmark.json ({"kv_compute_bytes": N, ...}),
which the installer reads to lower the core context. Exit 0 unless a check failed.`,
  options: {
    'no-benchmark': { type: 'boolean', description: 'skip the speed benchmark' },
    'out-dir': { type: 'string', value: '<dir>', description: 'write doctor.json and benchmark.json here instead' },
  },
  async run(ctx, a) {
    const outDir = str(a, 'out-dir');
    try {
      const report = await runDoctor(ctx, {
        benchmark: !bool(a, 'no-benchmark'),
        ...(outDir ? { outDir: resolve(ctx.deps.cwd, outDir) } : {}),
      });
      if (ctx.json) ctx.printJson(report);
      else {
        const failed = report.checks.filter((c) => c.status === 'fail').length;
        const warned = report.checks.filter((c) => c.status === 'warn').length;
        ctx.out(
          report.ok
            ? `all checks passed${warned ? ` (${warned} warning${warned > 1 ? 's' : ''})` : ''}`
            : `${failed} check(s) failed`,
        );
        if (report.files.doctor) ctx.out(`report: ${report.files.doctor}`);
      }
      return report.ok ? EXIT.ok : EXIT.error;
    } catch (err) {
      if (isAbortError(err)) throw new CliError('doctor interrupted', EXIT.interrupted);
      throw err;
    }
  },
};
