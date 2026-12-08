import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SLOTS } from '@opentruffle/shared';
import { z } from 'zod';
import { type AdapterRegistry, adapterGguf, adapterIdOfPath, scalesFor } from './adapters.js';
import { CONTAINER, type DreamContext } from './context.js';
import type { DoctorRunOptions } from './trainer-client.js';
import { errorMessage } from './util.js';

/**
 * `ot dream doctor` (§4.7.3 Smoke test), run at install and after updates. The trainer container
 * loads the model, asserts the LoRA targets, trains 5 steps, saves and converts to GGUF and writes
 * `doctor.json`. The trainer image has no llama-server, so when the report says `served: false`
 * the orchestrator runs the serve check itself: it restarts the core engine with the doctor's
 * adapter loaded at scale 0, sends one chat that enables it per request, then restarts the core
 * with the normal adapter set. Any failure switches Dream to insights-only mode with the reason.
 */

export const DoctorCheck = z.object({
  name: z.string(),
  ok: z.boolean(),
  detail: z.string().default(''),
  status: z.enum(['ok', 'failed', 'skipped']).default('ok'),
});
export const DoctorReport = z.object({
  ok: z.boolean(),
  served: z.boolean().default(false),
  checks: z.array(DoctorCheck).default([]),
  targets: z.record(z.string(), z.number()).default({}),
  adapter_dir: z.string().nullable().default(null),
  gguf_path: z.string().nullable().default(null),
  max_seq_len: z.number().nullable().default(null),
  peak_mem_gb: z.number().nullable().default(null),
});
export type DoctorReport = z.infer<typeof DoctorReport>;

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

export async function runDoctor(
  ctx: DreamContext,
  registry: AdapterRegistry,
  runner: DoctorRunner,
  o: { signal?: AbortSignal; steps?: number; maxSeqLen?: number; onLine?: (line: unknown) => void } = {},
): Promise<DoctorOutcome> {
  const signal = o.signal ?? new AbortController().signal;
  const workDir = join(ctx.paths.dream, 'doctor');
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  let report: DoctorReport | null = null;
  let serveCheck: DoctorOutcome['serveCheck'] = null;
  let reason: string | null = null;

  const restore = async () => {
    try {
      await registry.restartCore(registry.coreSet());
    } finally {
      await ctx.supervisor.start('ot-llm-embed').catch((e: unknown) => {
        ctx.log.warn('dream doctor: embedding engine did not restart', { err: errorMessage(e) });
      });
    }
  };

  await ctx.supervisor.stop('ot-llm-core');
  await ctx.supervisor.stop('ot-llm-embed');
  let restored = false;
  try {
    const res = await runner.doctor(
      { workDir, ...(o.steps ? { steps: o.steps } : {}), ...(o.maxSeqLen ? { maxSeqLen: o.maxSeqLen } : {}) },
      signal,
      o.onLine ?? (() => {}),
    );
    const file = join(workDir, 'doctor.json');
    if (existsSync(file)) {
      const parsed = DoctorReport.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      report = parsed.success ? parsed.data : null;
      if (!parsed.success) reason = 'doctor.json does not match the expected shape';
    } else {
      reason = `the smoke test wrote no report (exit ${res.code})`;
    }
    if (report && (!report.ok || res.code !== 0)) {
      const failed = report.checks.filter((c) => c.status === 'failed');
      reason = failed.length
        ? `smoke test failed: ${failed.map((c) => `${c.name}: ${c.detail}`).join('; ')}`
        : `smoke test failed (exit ${res.code})`;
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
          serveCheck = await serve(ctx, registry, id);
        } finally {
          rmSync(join(ctx.paths.adapters, id), { recursive: true, force: true });
        }
        if (!serveCheck.ok) reason = `the core engine could not serve the adapter: ${serveCheck.detail}`;
      }
    }
  } catch (e) {
    reason = `smoke test error: ${errorMessage(e)}`;
  } finally {
    try {
      await restore();
      restored = true;
    } catch (e) {
      ctx.log.error('dream doctor: core engine did not come back', { err: errorMessage(e) });
      reason ??= `the core engine did not restart: ${errorMessage(e)}`;
    }
  }
  const ok = reason === null && restored;
  const dream = ctx.settings.get('dream');
  ctx.settings.set('dream', { ...dream, mode: ok ? 'weights' : 'insights_only', mode_reason: ok ? null : reason });
  ctx.log.info('dream doctor finished', { ok, reason });
  return { ok, mode: ok ? 'weights' : 'insights_only', reason, report, serveCheck };
}

async function serve(
  ctx: DreamContext,
  registry: AdapterRegistry,
  id: string,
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
    const core = (await ctx.supervisor.status()).find((s) => s.unit === 'ot-llm-core');
    if (core?.adapters && !core.adapters.some((a) => adapterIdOfPath(a.path) === id)) {
      return { ok: false, detail: 'llama-server did not list the adapter after the restart' };
    }
    const res = await ctx.chat.complete(
      {
        messages: [{ role: 'user', content: 'Reply with one short friendly sentence.' }],
        max_tokens: 32,
        temperature: 0,
        reasoning: { effort: 'off' },
        lora: scalesFor(registry.loaded(), id),
      },
      { slot: SLOTS.worker },
    );
    if (!res.text.trim()) return { ok: false, detail: 'the chat with the adapter returned no text' };
    return { ok: true, detail: res.text.trim().slice(0, 200) };
  } catch (e) {
    return { ok: false, detail: errorMessage(e) };
  }
}
