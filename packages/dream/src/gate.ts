import { EVAL_METRICS, type EvalKind, type EvalResult, type GateDecision } from '@opentruffle/shared';
import { mulberry32 } from './util.js';

/**
 * Promotion gate (§4.7.5). Noise is a paired-bootstrap standard error (1,000 resamples) of the
 * candidate-minus-best delta; the trainer computes it for the likelihood and personalization
 * metrics, `evalgen.ts` for the generation evals with the same maths below.
 *
 * - Reject if any expected metric is missing, duplicated, non-finite, has negative SE, or (for
 *   capability/safety likelihood and generation metrics) has fewer than MIN_JUDGE_ITEMS paired items
 *   (the gate cannot check it and fails closed).
 * - Reject if any metric regresses beyond max(2·SE, δ): perplexity +1.5 % relative, accuracy-type
 *   −1.0 pt, IFEval / function calling −2.0 pt (other measures: 2·SE only).
 * - Promote only if at least one personalization metric improves beyond 2·SE and none regresses.
 *
 * Personalization metrics judged on fewer than MIN_JUDGE_ITEMS paired items are reported but never
 * promote on their own.
 */

export type Measure = EvalResult['measure'];

export const GATE_DELTAS = { pplRelative: 0.015, accuracy: 1.0, generation: 2.0 } as const;
export const MIN_JUDGE_ITEMS = 5;
export const BOOTSTRAP_RESAMPLES = 1000;

export function regressionDelta(measure: Measure, best: number): number {
  if (measure === 'ppl') return GATE_DELTAS.pplRelative * Math.abs(best);
  if (measure === 'accuracy') return GATE_DELTAS.accuracy;
  if (measure === 'generation') return GATE_DELTAS.generation;
  return 0;
}

/** `(regressed, improved)`: regressed beyond max(2·SE, δ), improved beyond 2·SE. */
export function judge(
  measure: Measure,
  higherIsBetter: boolean,
  candidate: number,
  best: number,
  se: number,
): { regressed: boolean; improved: boolean } {
  if (!Number.isFinite(candidate) || !Number.isFinite(best) || !Number.isFinite(se) || se < 0) {
    return { regressed: true, improved: false };
  }
  const gain = higherIsBetter ? candidate - best : best - candidate;
  return {
    regressed: -gain > Math.max(2 * se, regressionDelta(measure, best)),
    improved: gain > 2 * se,
  };
}

/**
 * Aggregate per-item `(num, den)` pairs the way the trainer does: perplexity = exp(−Σnum/Σden)
 * (num = summed log-probs, den = tokens), accuracy and generation = 100·Σnum/Σden (points),
 * log-likelihood and margins = Σnum/Σden.
 */
export function aggregate(measure: Measure, num: ArrayLike<number>, den: ArrayLike<number>): number {
  let n = 0;
  let d = 0;
  for (let i = 0; i < num.length; i++) {
    n += num[i] as number;
    d += den[i] as number;
  }
  if (d <= 0) return Number.NaN;
  const ratio = n / d;
  if (measure === 'ppl') return Math.exp(-ratio);
  if (measure === 'accuracy' || measure === 'generation') return 100 * ratio;
  return ratio;
}

export interface PairedItems {
  num: readonly number[];
  den: readonly number[];
}

/** Standard error of `metric(candidate) − metric(best)` under paired item resampling. */
export function pairedBootstrapSE(
  measure: Measure,
  cand: PairedItems,
  best: PairedItems,
  o: { resamples?: number; seed?: number } = {},
): number {
  const n = cand.num.length;
  if (n !== best.num.length) throw new RangeError('paired bootstrap needs the same items for candidate and best');
  const resamples = o.resamples ?? BOOTSTRAP_RESAMPLES;
  if (n < 2 || resamples < 2) return 0;
  const rand = mulberry32(o.seed ?? 1234);
  const deltas = new Float64Array(resamples);
  const cn = new Float64Array(n);
  const cd = new Float64Array(n);
  const bn = new Float64Array(n);
  const bd = new Float64Array(n);
  for (let b = 0; b < resamples; b++) {
    for (let i = 0; i < n; i++) {
      const j = Math.floor(rand() * n);
      cn[i] = cand.num[j] as number;
      cd[i] = cand.den[j] as number;
      bn[i] = best.num[j] as number;
      bd[i] = best.den[j] as number;
    }
    deltas[b] = aggregate(measure, cn, cd) - aggregate(measure, bn, bd);
  }
  let mean = 0;
  for (const x of deltas) mean += x;
  mean /= resamples;
  let ss = 0;
  for (const x of deltas) ss += (x - mean) ** 2;
  return Math.sqrt(ss / (resamples - 1));
}

/** Build an EvalResult from paired per-item scores (used for the generation evals). */
export function buildResult(o: {
  metric: string;
  kind: EvalKind;
  measure: Measure;
  higherIsBetter: boolean;
  candidate: PairedItems;
  best: PairedItems;
  resamples?: number;
  seed?: number;
}): EvalResult {
  const c = aggregate(o.measure, o.candidate.num, o.candidate.den);
  const b = aggregate(o.measure, o.best.num, o.best.den);
  const se = pairedBootstrapSE(o.measure, o.candidate, o.best, {
    ...(o.resamples !== undefined ? { resamples: o.resamples } : {}),
    ...(o.seed !== undefined ? { seed: o.seed } : {}),
  });
  const n = o.candidate.num.length;
  const j =
    n < MIN_JUDGE_ITEMS || !Number.isFinite(c) || !Number.isFinite(b)
      ? { regressed: !Number.isFinite(c) && Number.isFinite(b), improved: false }
      : judge(o.measure, o.higherIsBetter, c, b, se);
  return {
    metric: o.metric,
    kind: o.kind,
    measure: o.measure,
    higher_is_better: o.higherIsBetter,
    candidate: c,
    best: b,
    delta: c - b,
    se,
    regressed: j.regressed,
    improved: j.improved,
    n,
  };
}

export interface GateInput {
  results: readonly EvalResult[];
  /** Every metric the gate must see (missing → reject). */
  expected: readonly string[];
}

/** The 15 likelihood + 2 generation metrics plus the personalization metrics that had items. */
export function expectedMetrics(o: {
  likelihood?: readonly string[];
  generation?: readonly string[];
  personalization: readonly string[];
}): string[] {
  return [
    ...(o.likelihood ?? EVAL_METRICS.likelihood),
    ...(o.generation ?? EVAL_METRICS.generation),
    ...o.personalization,
  ];
}

const fmt = (x: number) => (Math.abs(x) >= 100 ? x.toFixed(1) : x.toPrecision(3));

export function decide(input: GateInput): GateDecision {
  const reasons: string[] = [];
  const seen = new Map<string, EvalResult>();
  const duplicates = new Set<string>();
  for (const r of input.results) {
    if (seen.has(r.metric)) duplicates.add(r.metric);
    else seen.set(r.metric, r);
  }
  for (const m of duplicates) {
    reasons.push(`duplicate metric ${m}: ambiguous evaluation output`);
  }

  for (const m of input.expected) {
    if (!seen.has(m)) reasons.push(`missing metric ${m}: the candidate could not be checked`);
  }

  const results: EvalResult[] = [];
  let regressions = 0;
  const improvedPersonal: string[] = [];
  for (const r of seen.values()) {
    const finite = Number.isFinite(r.candidate) && Number.isFinite(r.best) && Number.isFinite(r.se);
    const validSe = Number.isFinite(r.se) && r.se >= 0;
    let regressed: boolean;
    let improved: boolean;
    if (!finite) {
      regressed = true;
      improved = false;
      reasons.push(`${r.metric} is not finite (candidate ${r.candidate}, best ${r.best}, se ${r.se})`);
    } else if (!validSe) {
      regressed = true;
      improved = false;
      reasons.push(`${r.metric} has an invalid negative standard error (se ${r.se})`);
    } else if (r.n !== undefined && r.n < MIN_JUDGE_ITEMS) {
      if (r.kind === 'likelihood' || r.kind === 'generation') {
        // Capability/safety metrics with too few paired items cannot rule out regressions: fail closed.
        regressed = true;
        improved = false;
        reasons.push(`${r.metric} has too few items (${r.n} < ${MIN_JUDGE_ITEMS}) to check for regressions`);
      } else {
        // Personalization metric with too few paired items cannot promote; explicit trainer regression still counts.
        regressed = r.regressed;
        improved = false;
        if (regressed) reasons.push(`${r.metric} regressed (reported by the trainer)`);
      }
    } else {
      const j = judge(r.measure, r.higher_is_better, r.candidate, r.best, r.se);
      regressed = j.regressed || r.regressed;
      improved = j.improved && !regressed;
      if (regressed) {
        const limit = Math.max(2 * r.se, regressionDelta(r.measure, r.best));
        reasons.push(
          `${r.metric} regressed: ${fmt(r.best)} → ${fmt(r.candidate)} (beyond max(2·SE, δ) = ${fmt(limit)})`,
        );
      }
    }
    if (regressed) regressions++;
    if (improved && r.kind === 'personalization') improvedPersonal.push(r.metric);
    results.push({ ...r, regressed, improved });
  }

  const missing = input.expected.some((m) => !seen.has(m));
  const blocked = missing || duplicates.size > 0 || regressions > 0;
  if (!blocked && improvedPersonal.length === 0) {
    reasons.push('no personalization metric improved beyond 2·SE');
  }
  const promote = !blocked && improvedPersonal.length > 0;
  if (promote) {
    for (const m of improvedPersonal) {
      const r = seen.get(m) as EvalResult;
      reasons.push(`${m} improved: ${fmt(r.best)} → ${fmt(r.candidate)} (> 2·SE = ${fmt(2 * r.se)})`);
    }
  }
  return { decision: promote ? 'promote' : 'reject', reasons, results };
}
