/**
 * One-off long-context mode (§1.4 L4: "131K per slot, 1M native for one-off long jobs").
 *
 * Normally `ot-llm-core` runs `-c 524288 -np 4`: four 131K slots (§2.4). Qwen4-35B-A3B has a
 * 1,048,576-token native context, so a job over more material than one slot holds (a book-length
 * document, months of conversation) restarts core in long-context mode for that one job:
 *
 *   -c <1M + (parallel − 1) × per-slot> -np <parallel> --kv-unified
 *
 * `--kv-unified` makes the slots share one KV buffer, so one sequence may grow to the full context
 * while the other slots keep serving Main, the Bulletin and side threads with their usual 131K
 * (the agent still caps every normal request at ctx_total / parallel of the configured engine).
 * The extra KV cache is about 24 GB, which the supervisor's admission control accounts for
 * (`extraKvBytes`). After the job core restarts with its normal launch environment. Each restart
 * costs about a minute; requests in flight at that moment end `fence_lost` and are retried once.
 *
 * A marker file (`<data>/engines/long-context.json`) records that core runs in long-context mode,
 * so a core process that died mid-job restores the normal context at its next start (`recover`).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineArgs, EngineProfile, EngineUnit, InferenceDeps, OtConfig, Supervisor } from '@opentruffle/shared';
import { PROFILES } from './profiles.js';

/** Qwen4-35B-A3B's native context (docs/research/strix-models.md). */
export const LONG_CONTEXT_TOKENS = 1_048_576;

/** Launch args of the long-context mode: 1M for the long job plus the normal per-slot context for each other slot. */
export function longContextArgs(config: OtConfig): EngineArgs & { ctx_total: number } {
  const parallel = Math.max(1, config.engines.parallel);
  const perSlot = Math.floor(config.engines.ctx_total / parallel);
  return { ctx_total: LONG_CONTEXT_TOKENS + (parallel - 1) * perSlot, extra: ['--kv-unified'] };
}

export type LongContextPhase = 'starting' | 'running' | 'restoring';

export class LongContextError extends Error {
  override name = 'LongContextError';
  constructor(
    readonly code: 'unavailable' | 'busy' | 'start_failed',
    message: string,
  ) {
    super(message);
  }
}

export interface LongContextOptions extends InferenceDeps {
  supervisor: Supervisor & {
    profile?(): EngineProfile;
    start(unit: EngineUnit, args?: EngineArgs, o?: { signal?: AbortSignal }): Promise<void>;
  };
  /** Data directory (default `config.data_dir`); the marker goes to `<dataDir>/engines`. */
  dataDir?: string;
}

export interface LongContextEngine {
  /** Tokens one long job may use: prompt plus answer. */
  readonly maxTokens: number;
  /** Whether the active engine profile can run the mode (llama.cpp core: standard or lean). */
  available(): { ok: true } | { ok: false; reason: string };
  /** Set while a long-context job or recovery actively owns the core engine. */
  active(): { since: number; ctx_total: number } | null;
  /** True when the on-disk marker remains because a prior restore was skipped or failed. */
  markerPending?(): boolean;
  /**
   * Restart core with the long context, run `fn`, then restart core with its normal context.
   * One at a time: a second call while one runs throws `LongContextError('busy')`.
   */
  run<T>(
    fn: (info: { ctxTotal: number }) => Promise<T>,
    o?: {
      onPhase?: (phase: LongContextPhase) => void;
      /**
       * Checked when `fn` ends: true leaves core in long-context mode with the marker in place
       * (shutdown: `recover` restores the normal context at the next start instead of the stop
       * waiting for a restart).
       */
      skipRestore?: () => boolean;
      /** Cancels engine start/health-wait (e.g. on core shutdown). */
      signal?: AbortSignal;
    },
  ): Promise<T>;
  /** Boot recovery: restore the normal context if a previous process left core in long mode. */
  recover(o?: { signal?: AbortSignal }): Promise<boolean>;
}

interface Marker {
  since: number;
  ctx_total: number;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createLongContextEngine(o: LongContextOptions): LongContextEngine {
  const log = o.log.child({ mod: 'long-context' });
  const dir = join(o.dataDir ?? o.config.data_dir, 'engines');
  const markerPath = join(dir, 'long-context.json');
  let state: Marker | null = null;
  let busy = false;
  let pendingMarker = existsSync(markerPath);

  const profile = (): EngineProfile => {
    try {
      return o.supervisor.profile?.() ?? o.config.profile;
    } catch {
      return o.config.profile;
    }
  };

  function writeMarker(m: Marker): void {
    mkdirSync(dir, { recursive: true });
    const tmp = `${markerPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, `${JSON.stringify(m)}\n`, { mode: 0o640 });
    renameSync(tmp, markerPath);
    pendingMarker = true;
  }

  function clearMarker(): void {
    rmSync(markerPath, { force: true });
    pendingMarker = false;
  }

  function readMarker(): Marker | null {
    if (!existsSync(markerPath)) {
      pendingMarker = false;
      return null;
    }
    pendingMarker = true;
    try {
      const m = JSON.parse(readFileSync(markerPath, 'utf8')) as Partial<Marker>;
      return { since: Number(m.since) || 0, ctx_total: Number(m.ctx_total) || 0 };
    } catch {
      return { since: 0, ctx_total: 0 };
    }
  }

  async function startCore(args?: EngineArgs, signal?: AbortSignal): Promise<void> {
    if (signal) await o.supervisor.start('ot-llm-core', args, { signal });
    else if (args) await o.supervisor.start('ot-llm-core', args);
    else await o.supervisor.start('ot-llm-core');
  }

  /** Core back on its normal launch environment; the marker goes once that worked. */
  async function restore(signal?: AbortSignal): Promise<void> {
    await o.supervisor.stop('ot-llm-core');
    await startCore(undefined, signal);
    clearMarker();
    state = null;
  }

  function available(): { ok: true } | { ok: false; reason: string } {
    const p = profile();
    if (PROFILES[p].engine !== 'llamacpp') {
      return {
        ok: false,
        reason: `long-context jobs need the standard or lean engine profile (the ${p} profile runs Gufo)`,
      };
    }
    return { ok: true };
  }

  return {
    maxTokens: LONG_CONTEXT_TOKENS,
    available,
    active: () => (busy && state ? { ...state } : null),
    markerPending: () => pendingMarker || existsSync(markerPath),
    async run(fn, ro = {}) {
      if (busy) throw new LongContextError('busy', 'another long-context job is using the core engine');
      const av = available();
      if (!av.ok) throw new LongContextError('unavailable', av.reason);
      busy = true;
      const args = longContextArgs(o.config);
      try {
        state = { since: o.clock.now(), ctx_total: args.ctx_total };
        writeMarker(state);
        ro.onPhase?.('starting');
        log.info('restarting the core engine with a long context', { ctx_total: args.ctx_total });
        try {
          await o.supervisor.stop('ot-llm-core');
          await startCore(args, ro.signal);
        } catch (e) {
          log.error('the core engine did not start with the long context; restoring it', { err: errorMessage(e) });
          if (!ro.skipRestore?.() && !ro.signal?.aborted) {
            await restore(ro.signal).catch((re: unknown) =>
              log.error('restoring the core engine failed', { err: errorMessage(re) }),
            );
          }
          throw new LongContextError(
            'start_failed',
            `the core engine did not start with a ${args.ctx_total}-token context: ${errorMessage(e)}`,
          );
        }
        ro.onPhase?.('running');
        const restoreAfter = async () => {
          if (ro.skipRestore?.()) {
            // The marker stays: the next start of core (recover) restores the normal context.
            log.warn('leaving the core engine in long-context mode; its next start restores the context');
            return;
          }
          ro.onPhase?.('restoring');
          log.info('restoring the core engine context');
          try {
            await restore(ro.signal);
          } catch (e) {
            // The marker stays: the next start of core (recover) tries again. The job's result
            // is still good, so this does not fail it.
            log.error('restoring the core engine after a long-context job failed', { err: errorMessage(e) });
          }
        };
        let out: Awaited<ReturnType<typeof fn>>;
        try {
          out = await fn({ ctxTotal: args.ctx_total });
        } catch (e) {
          await restoreAfter();
          throw e;
        }
        await restoreAfter();
        return out;
      } finally {
        state = null;
        busy = false;
      }
    },
    async recover(ro = {}) {
      const m = readMarker();
      if (!m || busy) return false;
      const av = available();
      if (!av.ok) {
        log.warn('removing stale long-context marker on non-llama.cpp profile', { reason: av.reason });
        clearMarker();
        return false;
      }
      busy = true;
      state = m;
      try {
        log.warn('core was left in long-context mode by a previous run; restoring its normal context');
        await restore(ro.signal);
        return true;
      } finally {
        state = null;
        busy = false;
      }
    },
  };
}
