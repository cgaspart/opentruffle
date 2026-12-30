import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { type EngineProfile, EVAL_METRICS } from '@opentruffle/shared';
import { z } from 'zod';
import { errorMessage } from './util.js';

/**
 * The Dream eval pack (§2.3 `<data>/evals`, §4.7.5): `manifest.json` plus one `<metric>.jsonl` per
 * likelihood metric, the bundled `anchors.jsonl`, and the generation evals the orchestrator runs
 * (`generation/ifeval.jsonl`, `generation/hermes_fc.jsonl`: pinned IFEval and Hermes FC subsets). The release workflow
 * builds it with `scripts/build-evals-pack.py` and ships it inside the signed release tarball
 * (`<release>/evals`); the installer copies it into `<data>/evals` (deploy/lib/evals.sh), which the
 * trainer mounts read-only at `/evals`.
 *
 * The trainer fails closed without the pack (`evals_likelihood.build_pack_tasks`): a night would
 * stop the engines, train for hours and then fail. So the orchestrator checks the pack before a
 * night trains and reports a missing or damaged pack as insights-only mode with the reason, and
 * the smoke test (`ot dream doctor`) verifies every file against its sha256.
 */

const SHA256_RE = /^[a-f0-9]{64}$/i;

/** The parts of a *built* pack manifest this check reads (the trainer's PackManifest is stricter). */
const BuiltMetric = z.object({
  file: z.string().min(1),
  count: z.number().int().nonnegative().optional(),
  sha256: z.string().regex(SHA256_RE).optional(),
});
const BuiltManifest = z.object({
  schema_version: z.literal(1),
  metrics: z.record(z.string(), BuiltMetric),
  anchors: BuiltMetric.nullable().optional(),
  generation: z
    .object({ suites: z.record(z.string(), BuiltMetric) })
    .nullable()
    .optional(),
});

export interface EvalPackStatus {
  ok: boolean;
  dir: string;
  /** Likelihood metrics the pack provides (a usable file each). */
  metrics: string[];
  /** Whether the bundled anchors are present. */
  anchors: boolean;
  /** Generation eval suites the pack provides (`generation/<name>.jsonl`). */
  generation: string[];
  /** Human-readable problems, empty when ok. */
  problems: string[];
  /** Whether file contents were checked against their sha256 (`verify`). */
  verified: boolean;
}

export interface EvalPackCheckOptions {
  /** Hash every file and compare it with the manifest (slow: ~50 MB). Default false (stat only). */
  verify?: boolean;
  /** Metrics that must be present (default: the 15 likelihood metrics of §4.7.5). */
  required?: readonly string[];
  /** Generation suites that must be present (default: IFEval and Hermes FC, §4.7.5). */
  generation?: readonly string[];
  /** Require bundled anchors to be present in the pack (default: true). */
  requireAnchors?: boolean;
}

/** The first problems are enough to act on; the rest are summarised. */
const MAX_LISTED = 4;

/** A pack-relative file name that stays inside the pack directory. */
export function packFile(dir: string, file: string): string | null {
  if (isAbsolute(file)) return null;
  const n = normalize(file);
  if (n.startsWith('..') || n.includes('\0')) return null;
  return join(dir, n);
}

export interface VerifiedPackSuiteSpec {
  path: string;
  file: string;
  count: number;
  sha256: string;
}

/** Look up and validate a pinned generation suite entry in `<dir>/manifest.json`. */
export function readPackGenerationSpec(
  dir: string,
  name: string,
): { ok: true; spec: VerifiedPackSuiteSpec } | { ok: false; reason: string } {
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) return { ok: false, reason: `no eval pack at ${dir} (manifest.json is missing)` };
  let manifest: z.infer<typeof BuiltManifest>;
  try {
    const parsed = BuiltManifest.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    if (!parsed.success) return { ok: false, reason: `${manifestPath} is not a valid eval pack manifest` };
    manifest = parsed.data;
  } catch (e) {
    return { ok: false, reason: `cannot read ${manifestPath}: ${errorMessage(e)}` };
  }
  const spec = manifest.generation?.suites[name];
  if (!spec) return { ok: false, reason: `generation.${name}: not in the pack` };
  const r = checkFile(dir, `generation.${name}`, spec);
  if (r.problem || !r.path || spec.count === undefined || !spec.sha256) {
    return { ok: false, reason: r.problem ?? `generation.${name}: invalid pack entry` };
  }
  return { ok: true, spec: { path: r.path, file: spec.file, count: spec.count, sha256: spec.sha256 } };
}

async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

function checkFile(
  dir: string,
  name: string,
  spec: z.infer<typeof BuiltMetric>,
): { path: string | null; problem: string | null } {
  const path = packFile(dir, spec.file);
  if (!path) return { path: null, problem: `${name}: invalid file name ${JSON.stringify(spec.file)}` };
  let size: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) return { path, problem: `${name}: ${spec.file} is not a file` };
    size = st.size;
  } catch {
    return { path, problem: `${name}: ${spec.file} is missing` };
  }
  if (size === 0 || spec.count === 0) return { path, problem: `${name}: ${spec.file} has no items` };
  if (spec.count === undefined || !spec.sha256) {
    // The source manifest (evals/manifest.json) was copied instead of a built pack.
    return { path, problem: `${name}: the manifest has no item count or sha256 (not a built pack)` };
  }
  return { path, problem: null };
}

function summarise(problems: string[]): string[] {
  if (problems.length <= MAX_LISTED) return problems;
  return [...problems.slice(0, MAX_LISTED), `and ${problems.length - MAX_LISTED} more`];
}

function inspect(
  dir: string,
  required: readonly string[],
  generation: readonly string[],
  requireAnchors = true,
): {
  status: EvalPackStatus;
  files: { name: string; path: string; sha256: string }[];
} {
  const status: EvalPackStatus = {
    ok: false,
    dir,
    metrics: [],
    anchors: false,
    generation: [],
    problems: [],
    verified: false,
  };
  const files: { name: string; path: string; sha256: string }[] = [];
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    status.problems.push(`no eval pack at ${dir} (manifest.json is missing)`);
    return { status, files };
  }
  let manifest: z.infer<typeof BuiltManifest>;
  try {
    const parsed = BuiltManifest.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    if (!parsed.success) {
      status.problems.push(`${manifestPath} is not a valid eval pack manifest`);
      return { status, files };
    }
    manifest = parsed.data;
  } catch (e) {
    status.problems.push(`cannot read ${manifestPath}: ${errorMessage(e)}`);
    return { status, files };
  }
  const problems: string[] = [];
  for (const name of required) {
    const spec = manifest.metrics[name];
    if (!spec) {
      problems.push(`${name}: not in the pack`);
      continue;
    }
    const r = checkFile(dir, name, spec);
    if (r.problem) problems.push(r.problem);
    else {
      status.metrics.push(name);
      files.push({ name, path: r.path!, sha256: spec.sha256! });
    }
  }
  if (!manifest.anchors) {
    if (requireAnchors) problems.push('anchors: not in the pack');
  } else {
    const r = checkFile(dir, 'anchors', manifest.anchors);
    if (r.problem) problems.push(r.problem);
    else {
      status.anchors = true;
      files.push({ name: 'anchors', path: r.path!, sha256: manifest.anchors.sha256! });
    }
  }
  // The generation evals (IFEval, Hermes FC): without them the gate would judge candidates on the
  // orchestrator's synthetic development suites instead of the benchmarks §4.7.5 names.
  for (const name of generation) {
    const spec = manifest.generation?.suites[name];
    if (!spec) {
      problems.push(`generation.${name}: not in the pack`);
      continue;
    }
    const r = checkFile(dir, `generation.${name}`, spec);
    if (r.problem) problems.push(r.problem);
    else {
      status.generation.push(name);
      files.push({ name: `generation.${name}`, path: r.path!, sha256: spec.sha256! });
    }
  }
  status.problems = problems;
  status.ok = problems.length === 0;
  return { status, files };
}

/** Quick check (stat only): every required metric file is present and non-empty. */
export function checkEvalPack(dir: string, o: Omit<EvalPackCheckOptions, 'verify'> = {}): EvalPackStatus {
  const { status } = inspect(
    dir,
    o.required ?? EVAL_METRICS.likelihood,
    o.generation ?? EVAL_METRICS.generation,
    o.requireAnchors ?? true,
  );
  status.problems = summarise(status.problems);
  return status;
}

/** Full check: the quick check plus every file's sha256 against the manifest. */
export async function verifyEvalPack(
  dir: string,
  o: Omit<EvalPackCheckOptions, 'verify'> = {},
): Promise<EvalPackStatus> {
  const { status, files } = inspect(
    dir,
    o.required ?? EVAL_METRICS.likelihood,
    o.generation ?? EVAL_METRICS.generation,
    o.requireAnchors ?? true,
  );
  const problems = [...status.problems];
  for (const f of files) {
    try {
      if ((await sha256File(f.path)) !== f.sha256.toLowerCase()) {
        problems.push(`${f.name}: ${f.path} does not match its sha256 in the manifest`);
        status.metrics = status.metrics.filter((m) => m !== f.name);
        status.generation = status.generation.filter((g) => `generation.${g}` !== f.name);
        if (f.name === 'anchors') status.anchors = false;
      }
    } catch (e) {
      problems.push(`${f.name}: cannot read ${f.path}: ${errorMessage(e)}`);
    }
  }
  status.problems = summarise(problems);
  status.ok = problems.length === 0;
  status.verified = true;
  return status;
}

export interface RepairHintOptions {
  /** Local desktop install (`./install.sh`) rather than a system appliance (`/var/lib/opentruffle`). */
  desktop?: boolean;
  profile?: EngineProfile;
}

/** The insights-only reason shown in the PWA (Dream tab, Settings → Dream) for an unusable pack. */
export function evalPackReason(s: EvalPackStatus, o: RepairHintOptions = {}): string {
  const hint = o.desktop
    ? 'Repair Dream with: ./install.sh dream'
    : 'Reinstall it with: sudo /opt/opentruffle/current/deploy/install.sh --redo evals';
  return `The Dream eval pack is missing or damaged (${s.problems.join('; ')}). ${hint}`;
}

export interface BaseModelStatus {
  ok: boolean;
  dir: string;
  problems: string[];
}

/**
 * Quick check of the HF bf16 training checkpoint (`<data>/models/core-hf/Qwen4-35B-A3B`) that the
 * container trainer mounts at `/base:ro`. Catches missing directories, missing `config.json`,
 * missing `.safetensors` files, and incomplete sharded downloads listed in
 * `model.safetensors.index.json`.
 */
export function checkBaseModel(dir: string): BaseModelStatus {
  const problems: string[] = [];
  if (!existsSync(dir)) {
    return { ok: false, dir, problems: [`no training checkpoint at ${dir}`] };
  }
  let entries: string[];
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) return { ok: false, dir, problems: [`${dir} is not a directory`] };
    entries = readdirSync(dir);
  } catch (e) {
    return { ok: false, dir, problems: [`cannot read ${dir}: ${errorMessage(e)}`] };
  }
  const configPath = join(dir, 'config.json');
  try {
    const st = statSync(configPath);
    if (!st.isFile() || st.size === 0) problems.push('config.json is empty');
  } catch {
    problems.push('config.json is missing');
  }

  const indexPath = join(dir, 'model.safetensors.index.json');
  if (existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as { weight_map?: Record<string, unknown> };
      const shards = [
        ...new Set(Object.values(parsed.weight_map ?? {}).filter((v): v is string => typeof v === 'string')),
      ];
      if (shards.length === 0) {
        problems.push('model.safetensors.index.json lists no weight shards');
      } else {
        const missing: string[] = [];
        for (const shard of shards) {
          const path = packFile(dir, shard);
          if (!path) {
            missing.push(shard);
            continue;
          }
          try {
            const st = statSync(path);
            if (!st.isFile() || st.size === 0) missing.push(shard);
          } catch {
            missing.push(shard);
          }
        }
        if (missing.length > 0) {
          problems.push(
            `missing ${missing.length} of ${shards.length} weight shards (${missing.slice(0, 2).join(', ')})`,
          );
        }
      }
    } catch (e) {
      problems.push(`model.safetensors.index.json is unreadable: ${errorMessage(e)}`);
    }
  } else {
    const tensors = entries.filter((f) => {
      if (!f.endsWith('.safetensors')) return false;
      try {
        const st = statSync(join(dir, f));
        return st.isFile() && st.size > 0;
      } catch {
        return false;
      }
    });
    if (tensors.length === 0) problems.push('no .safetensors weight files found');
  }

  return { ok: problems.length === 0, dir, problems: summarise(problems) };
}

/** The insights-only reason shown when the bf16 training checkpoint is absent or incomplete. */
export function baseModelReason(s: BaseModelStatus, o: RepairHintOptions = {}): string {
  const profile = o.profile ?? 'standard';
  const hint = o.desktop
    ? `Run ./install.sh dream (or ot models pull --profile ${profile} --include-dream-base)`
    : `Download it with: ot models pull --profile ${profile} --include-dream-base`;
  return `The Dream training checkpoint is missing or incomplete (${s.problems.join('; ')}). ${hint}`;
}
