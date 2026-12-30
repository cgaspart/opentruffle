import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DreamDoctorCheck, DreamDoctorReport, SLOTS } from '@opentruffle/shared';
import { z } from 'zod';
import { type AdapterRegistry, adapterBindingMatches, adapterGguf, DreamConflictError, scalesFor } from './adapters.js';
import {
  CONTAINER,
  chatUnitForProfile,
  type DreamContext,
  GIB,
  isDesktopInstall,
  UNMANAGED_ENGINES,
  WEIGHT_PROFILES,
} from './context.js';
import { baseModelReason, evalPackReason, verifyEvalPack } from './evalpack.js';
import { restoreEngines, stopEngines } from './restore-engines.js';
import type { DoctorRunOptions } from './trainer-client.js';
import { errorMessage, MINUTE } from './util.js';

/**
 * `ot dream doctor` (§4.7.3 Smoke test), run at install and after updates. The trainer container
 * loads the model, asserts the LoRA targets, trains 5 steps, saves and converts to GGUF and writes
 * `doctor.json`. The trainer image has no llama-server, so when the report says `served: false`
 * the orchestrator runs the serve check itself: it restarts the core engine with the doctor's
 * adapter loaded at scale 0, sends one chat that enables it per request, then restarts the core
 * with the normal adapter set. Any failure switches Dream to insights-only mode with the reason.
 */

/** The trainer's `doctor.json` (shared/dream.ts DreamDoctorReport, schemas/trainer-doctor.schema.json). */
export const DoctorCheck = DreamDoctorCheck;
/** Strict on `ok`: a report that does not say it passed is not a pass. */
export const DoctorReport = DreamDoctorReport.extend({ ok: z.boolean() });
export type DoctorReport = DreamDoctorReport;

export interface DoctorRunner {
  doctor(o: DoctorRunOptions, signal: AbortSignal, onLine: (line: unknown) => void): Promise<{ code: number }>;
}

export interface DoctorOutcome {
  ok: boolean;
  mode: 'weights' | 'insights_only';
  reason: string | null;
  report: DoctorReport | null;
  /** Result of the orchestrator's own serve check (null when the trainer already served it). */
  serveCheck: { ok: boolean; detail: string } | null;
}

/** Map a path inside the doctor container (`/work/...`) to the host work dir. */
const hostPath = (workDir: string, p: string) =>
  p.startsWith(`${CONTAINER.work}/`) ? join(workDir, p.slice(CONTAINER.work.length + 1)) : p;

function reportFailure(report: DoctorReport, code: number): string | null {
  const failed = report.checks.filter((c) => c.status === 'failed' || (c.status === 'ok' && !c.ok));
  if (failed.length) return `smoke test failed: ${failed.map((c) => `${c.name}: ${c.detail}`).join('; ')}`;
  if (!report.ok || code !== 0) return `smoke test failed (exit ${code})`;
  // A skipped llama_server check is expected on the container image. Only the live core can cover it.
  if (report.served && report.checks.some((c) => c.name === 'llama_server' && c.status === 'skipped')) {
    return 'smoke test claimed to serve the adapter but skipped the llama_server check';
  }
  const missing = ['train', 'convert'].filter(
    (name) => !report.checks.some((c) => c.name === name && c.status === 'ok' && c.ok),
  );
  return missing.length ? `smoke test lacks successful checks: ${missing.join(', ')}` : null;
}

export async function runDoctor(
  ctx: DreamContext,
  registry: AdapterRegistry,
  runner: DoctorRunner,
  o: {
    signal?: AbortSignal;
    steps?: number;
    maxSeqLen?: number;
    onLine?: (line: unknown) => void;
    /** An optional check of a skipped night must never change how the next night trains. */
    applyMode?: boolean;
  } = {},
): Promise<DoctorOutcome> {
  function recordMode(reason: string | null) {
    if (o.applyMode === false) return;
    const dream = ctx.settings.get('dream');
    ctx.settings.set('dream', { ...dream, mode: reason === null ? 'weights' : 'insights_only', mode_reason: reason });
  }
  const profile = ctx.profile();
  if (!WEIGHT_PROFILES.has(profile)) {
    throw new DreamConflictError(`Dream smoke test needs the standard, lean, or turbo profile (current: ${profile})`);
  }
  o.signal?.throwIfAborted();
  // The trainer cannot evaluate a candidate without the likelihood eval pack (§4.7.5) or train
  // without the bf16 base checkpoint: check both before stopping the engines for the smoke test.
  if (ctx.evalPack || ctx.baseModelCheck) {
    // A no-op supervisor cannot free the GPU memory held by external engines.
    if (ctx.config.engines.supervisor === 'none') {
      recordMode(UNMANAGED_ENGINES);
      return { ok: false, mode: 'insights_only', reason: UNMANAGED_ENGINES, report: null, serveCheck: null };
    }
    const desktop = isDesktopInstall(ctx.config);
    if (ctx.evalPack) {
      const pack = await verifyEvalPack(ctx.paths.evals);
      o.signal?.throwIfAborted();
      if (!pack.ok) {
        const reason = evalPackReason(pack, { desktop });
        recordMode(reason);
        ctx.log.warn('dream doctor: the eval pack is not usable', { problems: pack.problems });
        return { ok: false, mode: 'insights_only', reason, report: null, serveCheck: null };
      }
    }
    if (ctx.baseModelCheck) {
      const bm = ctx.baseModelCheck();
      if (!bm.ok) {
        const reason = baseModelReason(bm, { desktop, profile });
        recordMode(reason);
        ctx.log.warn('dream doctor: the training checkpoint is missing or incomplete', { problems: bm.problems });
        return { ok: false, mode: 'insights_only', reason, report: null, serveCheck: null };
      }
    }
  }
  if (ctx.tuning.minFreeDiskBytes > 0) {
    const freeBytes = ctx.freeDiskBytes(ctx.paths.dataDir);
    if (freeBytes !== null && freeBytes < ctx.tuning.minFreeDiskBytes) {
      const freeGiB = freeBytes / GIB;
      const needGiB = ctx.tuning.minFreeDiskBytes / GIB;
      const reason = `not enough free disk space for Dream (${freeGiB.toFixed(1)} GiB free, need at least ${needGiB.toFixed(1)} GiB)`;
      recordMode(reason);
      ctx.log.warn('dream doctor: insufficient free disk space', { freeGiB, needGiB, dir: ctx.paths.dataDir });
      return { ok: false, mode: 'insights_only', reason, report: null, serveCheck: null };
    }
  }
  const workDir = join(ctx.paths.dream, 'doctor');
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(join(workDir, 'adapters'), { recursive: true });
  let report: DoctorReport | null = null;
  let serveCheck: DoctorOutcome['serveCheck'] = null;
  let reason: string | null = null;

  // A disconnected CLI cannot rescue a hung trainer. Abort through its normal stop path
  // and wait for it to exit before loading the engines back into the same GPU memory.
  const watchdog = new AbortController();
  const signal = o.signal ? AbortSignal.any([watchdog.signal, o.signal]) : watchdog.signal;
  let disarm: (() => void) | undefined;
  const progress = () => {
    disarm?.();
    disarm = ctx.clock.setTimeout(
      () => watchdog.abort(new Error('the Dream smoke test made no progress for 45 minutes')),
      45 * MINUTE,
    );
  };

  const stopped = { core: false, embed: false, rerank: false };
  try {
    await stopEngines(ctx, 'doctor', stopped);
    signal.throwIfAborted();
    progress();
    const res = await runner.doctor(
      { workDir, ...(o.steps ? { steps: o.steps } : {}), ...(o.maxSeqLen ? { maxSeqLen: o.maxSeqLen } : {}) },
      signal,
      (line) => {
        if (line && typeof line === 'object' && 'type' in line && line.type === 'progress') progress();
        o.onLine?.(line);
      },
    );
    signal.throwIfAborted();
    const file = join(workDir, 'doctor.json');
    if (existsSync(file)) {
      const parsed = DoctorReport.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      report = parsed.success ? parsed.data : null;
      reason = report ? reportFailure(report, res.code) : 'doctor.json does not match the expected shape';
    } else {
      reason = `the smoke test wrote no report (exit ${res.code})`;
    }
    if (report?.ok && !report.served && !reason) {
      // The trainer could not load the adapter in llama-server: do it with the real engine.
      const gguf = report.gguf_path ? hostPath(workDir, report.gguf_path) : null;
      if (!gguf || !existsSync(gguf)) {
        reason = 'the smoke test produced no GGUF adapter';
      } else {
        const id = `doctor-${ctx.clock.now()}`;
        const dest = adapterGguf(ctx, id);
        mkdirSync(join(ctx.paths.adapters, id), { recursive: true });
        copyFileSync(gguf, dest);
        try {
          progress();
          serveCheck = await serve(ctx, registry, id, signal);
          signal.throwIfAborted();
        } finally {
          rmSync(join(ctx.paths.adapters, id), { recursive: true, force: true });
        }
        if (!serveCheck.ok) reason = `the core engine could not serve the adapter: ${serveCheck.detail}`;
      }
    }
  } catch (e) {
    reason = `smoke test error: ${errorMessage(signal.aborted ? signal.reason : e)}`;
  } finally {
    disarm?.();
    try {
      await restoreEngines(ctx, registry, stopped);
    } catch (e) {
      ctx.log.error('dream doctor: could not restore the engines', { err: errorMessage(e) });
      reason = reason ? `${reason}. ${errorMessage(e)}` : errorMessage(e);
    }
  }
  const ok = reason === null;
  recordMode(reason);
  ctx.log.info('dream doctor finished', { ok, reason });
  return { ok, mode: ok ? 'weights' : 'insights_only', reason, report, serveCheck };
}

async function serve(
  ctx: DreamContext,
  registry: AdapterRegistry,
  id: string,
  signal: AbortSignal,
): Promise<{ ok: boolean; detail: string }> {
  const set = registry.coreSet();
  const pseudo = {
    id,
    dream_id: null,
    parent_id: null,
    base_model: ctx.baseModel,
    rank: 16,
    path: join(ctx.paths.adapters, id),
    status: 'candidate' as const,
    metrics: null,
    created_at: ctx.clock.now(),
    promoted_at: null,
  };
  try {
    await registry.restartCore({ ...set, candidate: pseudo });
    const chatUnit = chatUnitForProfile(ctx.profile());
    const core = (await ctx.supervisor.status()).find((s) => s.unit === chatUnit);
    const loaded = registry.loaded();
    if (!adapterBindingMatches(core, loaded, id, chatUnit)) {
      return { ok: false, detail: 'could not verify the adapter at the expected ID on the active core engine' };
    }
    const res = await ctx.chat.complete(
      {
        messages: [{ role: 'user', content: 'Reply with one short friendly sentence.' }],
        max_tokens: 32,
        temperature: 0,
        reasoning: { effort: 'off' },
        lora: scalesFor(loaded, id),
      },
      { slot: SLOTS.worker, signal },
    );
    if (!res.text.trim()) return { ok: false, detail: 'the chat with the adapter returned no text' };
    return { ok: true, detail: res.text.trim().slice(0, 200) };
  } catch (e) {
    return { ok: false, detail: errorMessage(e) };
  }
}
