import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  EVAL_METRICS,
  type EvalResult,
  TrainerConfig,
  type TrainerEvalsFile,
  type TrainerLine,
  type TrainerMetricsFile,
} from '@opentruffle/shared';
import type { DreamPaths, TrainerRunner } from './context.js';
import type { DoctorRunner } from './doctor.js';
import { parseJson } from './util.js';

/**
 * FakeTrainer (§7.3): stands in for the trainer container in tests and `pnpm dev:mock`. It honours
 * the file contract — reads config.json and dataset.jsonl, writes a stub adapter
 * (`adapter_model.safetensors`, `adapter.gguf`), `evals.json` and finally `metrics.json` — and
 * prints TrainerLine JSONL, with a configurable gate outcome.
 */
export type FakeTrainerOutcome =
  /** A personalization metric improves, nothing regresses. */
  | 'promote'
  /** wikitext perplexity regresses beyond δ. */
  | 'regress'
  /** Nothing improves beyond noise. */
  | 'flat'
  /** One likelihood metric is missing from evals.json. */
  | 'missing_metric'
  /** A diverged candidate (non-finite written as ±1e30, regressed). */
  | 'diverged'
  /** Exit 0 but no metrics.json (incomplete adapter). */
  | 'no_metrics'
  /** Exit 1 with a fatal error line. */
  | 'fail'
  /** Runs until stopped (SIGTERM → exit 143, checkpoint kept). */
  | 'hang';

export interface FakeTrainerCall {
  configPath: string;
  config: TrainerConfig;
  records: number;
  /** Parsed dataset.jsonl lines observed when the trainer ran (before post-night purge). */
  dataset: Record<string, unknown>[];
}

export interface FakeTrainer extends TrainerRunner, DoctorRunner {
  readonly calls: FakeTrainerCall[];
  /** Number of times `stopOrphans()` was called during boot recovery. */
  orphansStopped: number;
  outcome: FakeTrainerOutcome;
  /** Doctor result: `served` false makes the orchestrator run its own serve check. */
  doctorResult: { ok: boolean; served: boolean; failCheck?: string };
  /** Resolves when a `hang` run has started (tests wake it). */
  started(): Promise<void>;
}

/** Host path of a container path under the trainer mounts. */
function host(paths: DreamPaths, nightDir: string, p: string): string {
  if (p.startsWith('/adapters/')) return join(paths.adapters, p.slice('/adapters/'.length));
  if (p.startsWith('/work/')) return join(nightDir, p.slice('/work/'.length));
  return p;
}

function result(
  metric: string,
  kind: EvalResult['kind'],
  measure: EvalResult['measure'],
  hib: boolean,
  best: number,
  cand: number,
  se: number,
): EvalResult {
  return {
    metric,
    kind,
    measure,
    higher_is_better: hib,
    candidate: cand,
    best,
    delta: cand - best,
    se,
    regressed: false,
    improved: false,
    n: 100,
  };
}

export function fakeEvals(
  outcome: FakeTrainerOutcome,
  personalization: string[],
  metrics?: string[],
): TrainerEvalsFile {
  const likelihood: EvalResult[] = [];
  for (const m of metrics ?? EVAL_METRICS.likelihood) {
    if (outcome === 'missing_metric' && m === 'mmlu_pro') continue;
    const ppl = m.endsWith('_ppl');
    const acc = m === 'mmlu_pro' || m === 'arc_challenge' || m === 'hellaswag';
    if (ppl) {
      const best = 8;
      const cand =
        outcome === 'regress' && m === 'wikitext_ppl'
          ? 8.6
          : outcome === 'diverged' && m === 'wikitext_ppl'
            ? 1e30
            : 8.01;
      const r = result(m, 'likelihood', 'ppl', false, best, cand, 0.02);
      if (outcome === 'diverged' && m === 'wikitext_ppl') {
        r.se = 0;
        r.regressed = true;
      }
      likelihood.push(r);
    } else if (acc) likelihood.push(result(m, 'likelihood', 'accuracy', true, 60, 59.8, 0.4));
    else likelihood.push(result(m, 'likelihood', 'loglik', true, -1.2, -1.201, 0.01));
  }
  const pers: EvalResult[] = [];
  for (const m of personalization) {
    if (m === 'gold_ppl')
      pers.push(result(m, 'personalization', 'ppl', false, 5, outcome === 'promote' ? 4.6 : 5.0, 0.05));
    else pers.push(result(m, 'personalization', 'margin', true, 0.1, outcome === 'promote' ? 0.35 : 0.1, 0.03));
  }
  return { schema_version: 1, likelihood, personalization: pers };
}

export function createFakeTrainer(paths: DreamPaths, o: { outcome?: FakeTrainerOutcome } = {}): FakeTrainer {
  const calls: FakeTrainerCall[] = [];
  let startedResolve: () => void = () => {};
  let startedP = new Promise<void>((r) => {
    startedResolve = r;
  });
  const tick = () => new Promise<void>((r) => setImmediate(r));

  const fake: FakeTrainer = {
    calls,
    orphansStopped: 0,
    outcome: o.outcome ?? 'promote',
    doctorResult: { ok: true, served: false },
    started: () => startedP,
    async stopOrphans() {
      fake.orphansStopped++;
    },

    async run(configPath, signal, onLine) {
      const nightDir = dirname(configPath);
      const config = TrainerConfig.parse(JSON.parse(readFileSync(configPath, 'utf8')));
      const datasetPath = join(nightDir, 'dataset.jsonl');
      const lines = existsSync(datasetPath) ? readFileSync(datasetPath, 'utf8').split('\n').filter(Boolean) : [];
      const dataset = lines.map((l) => parseJson<Record<string, unknown>>(l, {}));
      calls.push({ configPath, config, records: lines.length, dataset });
      const emit = (l: TrainerLine) => onLine(JSON.stringify(l));
      const kinds = new Set(
        lines
          .map((l) => parseJson<{ type?: string; kind?: string }>(l, {}))
          .filter((r) => r.type === 'personalization')
          .map((r) => r.kind),
      );
      const personal = [
        ...(kinds.has('gold') ? ['gold_ppl', 'preference_margin'] : []),
        ...(kinds.has('authored') ? ['authorship_margin'] : []),
      ];
      const outcome = fake.outcome;
      emit({ type: 'progress', phase: 'teacher', pct: 0, line: 'teacher pre-pass' });
      await tick();
      if (outcome === 'hang') {
        emit({ type: 'progress', phase: 'training', pct: 10, line: 'training' });
        startedResolve();
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        mkdirSync(join(nightDir, 'checkpoint'), { recursive: true });
        writeFileSync(join(nightDir, 'checkpoint', 'step.json'), '{"step":12}\n');
        emit({
          type: 'error',
          message: 'interrupted: received SIGTERM during training; checkpoint at step 12 saved',
          fatal: true,
        });
        startedP = new Promise<void>((r) => {
          startedResolve = r;
        });
        return { code: 143 };
      }
      if (signal.aborted) return { code: 143 };
      if (outcome === 'fail') {
        emit({ type: 'error', message: 'RuntimeError: HIP out of memory', fatal: true });
        return { code: 1 };
      }
      emit({ type: 'progress', phase: 'training', pct: 50, line: 'step 3/5' });
      emit({ type: 'metric', name: 'loss', value: 0.42, step: 3 });
      await tick();
      const outDir = host(paths, nightDir, `${config.adapters_dir}/${config.output_adapter_id}`);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, 'adapter_model.safetensors'), Buffer.from('fake-safetensors'));
      writeFileSync(join(outDir, 'adapter_config.json'), '{"r":16,"lora_alpha":32}\n');
      writeFileSync(join(outDir, 'adapter.gguf'), Buffer.from('GGUFfake'));
      emit({ type: 'progress', phase: 'evals_likelihood', pct: 80, line: 'likelihood evals' });
      const evals = fakeEvals(outcome, personal, config.evals.metrics);
      writeFileSync(join(nightDir, 'evals.json'), `${JSON.stringify(evals)}\n`);
      for (const r of [...evals.likelihood, ...evals.personalization]) emit({ type: 'eval', result: r });
      emit({ type: 'progress', phase: 'converting', pct: 95, line: 'convert to GGUF' });
      const metrics: TrainerMetricsFile = {
        schema_version: 1,
        adapter_dir: `${config.adapters_dir}/${config.output_adapter_id}`,
        gguf_path: `${config.adapters_dir}/${config.output_adapter_id}/adapter.gguf`,
        train_loss: 0.42,
        steps: 5,
        scored_tokens: lines.length * 100,
        wall_s: 12,
        peak_mem_gb: 71.5,
        consolidation: config.consolidation,
      };
      if (outcome !== 'no_metrics') writeFileSync(join(outDir, 'metrics.json'), `${JSON.stringify(metrics)}\n`);
      emit({ type: 'done', adapter_dir: metrics.adapter_dir, gguf_path: metrics.gguf_path, metrics: { steps: 5 } });
      return { code: 0 };
    },

    async doctor(d, _signal, onLine) {
      const r = fake.doctorResult;
      const adapterDir = join(d.workDir, 'adapters', 'doctor-1');
      mkdirSync(adapterDir, { recursive: true });
      writeFileSync(join(adapterDir, 'adapter.gguf'), Buffer.from('GGUFdoctor'));
      const checks = [
        { name: 'model_load', ok: true, detail: 'Qwen4MoeForCausalLM', status: 'ok' },
        {
          name: 'targets',
          ok: r.failCheck !== 'targets',
          detail: r.failCheck === 'targets' ? 'no shared expert' : '160 modules',
          status: r.failCheck === 'targets' ? 'failed' : 'ok',
        },
        { name: 'train', ok: true, detail: '5 steps', status: 'ok' },
        { name: 'convert', ok: true, detail: '/work/adapters/doctor-1/adapter.gguf', status: 'ok' },
        r.served
          ? { name: 'llama_server', ok: true, detail: 'hello', status: 'ok' }
          : { name: 'llama_server', ok: false, detail: 'skipped: no --llama-server', status: 'skipped' },
      ];
      const ok = r.ok && !r.failCheck;
      writeFileSync(
        join(d.workDir, 'doctor.json'),
        `${JSON.stringify({ ok, served: r.served, checks, targets: { attention: 40 }, adapter_dir: '/work/adapters/doctor-1', gguf_path: '/work/adapters/doctor-1/adapter.gguf', max_seq_len: 8192, peak_mem_gb: 70 })}\n`,
      );
      onLine(
        JSON.stringify({
          type: 'done',
          adapter_dir: '/work/adapters/doctor-1',
          gguf_path: '/work/adapters/doctor-1/adapter.gguf',
          metrics: { steps: 5 },
        }),
      );
      return { code: ok ? 0 : 1 };
    },
  };
  return fake;
}
