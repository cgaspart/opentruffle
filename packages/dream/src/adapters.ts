import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Adapter, AdapterMetrics, EngineStatus, Palette } from '@opentruffle/shared';
import { chatUnitForProfile, type DreamContext, WEIGHT_PROFILES } from './context.js';
import { errorMessage } from './util.js';

/**
 * Adapter registry (§4.7.5, §1.4 L19): every adapter is kept on disk forever under
 * `<data>/adapters/<id>/`; the `adapters` table is a version tree (parent pointers). At most one
 * adapter is `active` and one `previous`; the core engine loads them as
 * `--lora <active> --lora <previous> [--lora <candidate>] --lora-init-without-apply`
 * (llama-server adapter ids follow that order, §2.4), so rolling back to the previous adapter is
 * an instant scale swap and any other rollback is a core restart.
 */

export class DreamConflictError extends Error {
  override name = 'DreamConflictError';
}
export class DreamNotFoundError extends Error {
  override name = 'DreamNotFoundError';
}

export const adapterDir = (ctx: Pick<DreamContext, 'paths'>, id: string) => join(ctx.paths.adapters, id);
export const adapterGguf = (ctx: Pick<DreamContext, 'paths'>, id: string) =>
  join(ctx.paths.adapters, id, 'adapter.gguf');

/** The adapter id inside an adapter path (`…/adapters/<id>/adapter.gguf`, host or container). */
export function adapterIdOfPath(path: string): string | null {
  const m = /\/adapters\/([^/]+)\/adapter\.gguf$/.exec(path);
  return m ? (m[1] as string) : null;
}

export interface CoreSet {
  active: Adapter | null;
  previous: Adapter | null;
  candidate?: Adapter | null;
}

/** Supervisor.restartCore argument for a set (host paths; the supervisor maps them into the container). */
export function restartArgs(ctx: Pick<DreamContext, 'paths'>, set: CoreSet) {
  return {
    ...(set.active ? { activePath: adapterGguf(ctx, set.active.id) } : {}),
    ...(set.previous ? { previousPath: adapterGguf(ctx, set.previous.id) } : {}),
    ...(set.candidate ? { candidatePath: adapterGguf(ctx, set.candidate.id) } : {}),
  };
}

/** Adapter ids in llama-server load order (active, previous, candidate; absent ones skipped). */
export function loadOrder(set: CoreSet): string[] {
  return [set.active, set.previous, set.candidate].filter((a): a is Adapter => !!a).map((a) => a.id);
}

/** Per-adapter scales that enable exactly `enabled` (null = base model) among `loaded`. */
export function scalesFor(loaded: readonly string[], enabled: string | null): { id: number; scale: number }[] {
  return loaded.map((id, i) => ({ id: i, scale: id === enabled ? 1 : 0 }));
}

/** The registry records the requested load order. Verify the numeric ID used by scalesFor against the engine. */
export function adapterBindingMatches(
  core: EngineStatus | undefined,
  loaded: readonly string[],
  id: string,
  unit: 'ot-llm-core' | 'ot-gufo' = 'ot-llm-core',
): boolean {
  if (core?.unit !== unit || core.state !== 'active' || !core.adapters) return false;
  const index = loaded.indexOf(id);
  return index >= 0 && core.adapters.some((a) => a.id === index && adapterIdOfPath(a.path) === id);
}

const LOADED_KEY = 'engine.loaded_adapters';

/**
 * Update `OT_LORA_SCALES` in `<dataDir>/engines/<chatUnit>.env` (if present) so a subsequent
 * non-adapter restart (e.g. a long-context job or systemd restart) preserves an instant rollback
 * instead of reloading the rolled-back adapter at scale 1.
 */
function persistCoreScales(ctx: DreamContext, scales: readonly { id: number; scale: number }[]): void {
  const unit = chatUnitForProfile(ctx.profile());
  const path = join(ctx.paths.dataDir, 'engines', `${unit}.env`);
  if (!existsSync(path)) return;
  try {
    const formatted = scales.map((s) => `${s.id}:${s.scale}`).join(' ');
    const line = `OT_LORA_SCALES="${formatted}"`;
    const prev = readFileSync(path, 'utf8');
    const next = /^OT_LORA_SCALES=.*$/m.test(prev)
      ? prev.replace(/^OT_LORA_SCALES=.*$/m, line)
      : `${prev.replace(/\n?$/, '\n')}${line}\n`;
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, next, { mode: 0o640 });
    renameSync(tmp, path);
  } catch (e) {
    ctx.log.warn('dream: could not persist OT_LORA_SCALES to core env file', { err: errorMessage(e) });
  }
}

function emitAdapterChanged(ctx: DreamContext, adapterId: string | null): void {
  ctx.bus.emit('dream.finished', {
    dream_id: adapterId === null ? 'adapter:reset' : `adapter:${adapterId}`,
    status: 'promoted',
    adapter_id: adapterId,
    summary: adapterId === null ? 'Reset to the base model.' : `Activated adapter ${adapterId}.`,
  });
}

export interface AdapterRegistry {
  active(): Adapter | null;
  previous(): Adapter | null;
  coreSet(): CoreSet;
  /** Adapter ids the core engine has loaded, in llama-server id order. */
  loaded(): string[];
  /** Restart the core with a set and record what it loaded. */
  restartCore(set: CoreSet): Promise<void>;
  createCandidate(o: {
    id: string;
    dreamId: string;
    parentId: string | null;
    metrics?: AdapterMetrics | null;
  }): Adapter;
  setMetrics(id: string, metrics: AdapterMetrics, palette?: Palette | null): Adapter;
  /**
   * Candidate → active, active → previous, previous → retired; restarts the core with the new set.
   * When the restart fails the registry is put back as it was and the error is rethrown.
   */
  promote(candidateId: string): Promise<Adapter>;
  /** Candidate → rejected (kept on disk); restarts the core without it. */
  reject(candidateId: string): Promise<void>;
  /** Roll back to any once-promoted adapter, or reset to the base model (null). */
  activate(adapterId: string | null): Promise<void>;
  /** Align the running engine with the registry after a restart (best effort). */
  reconcile(): Promise<void>;
}

export function createAdapterRegistry(ctx: DreamContext): AdapterRegistry {
  const { store } = ctx;
  const now = () => ctx.clock.now();
  const setLoaded = (ids: string[]) => store.setState(LOADED_KEY, ids, now());

  const reg: AdapterRegistry = {
    active: () => store.adapterByStatus('active') ?? null,
    previous: () => store.adapterByStatus('previous') ?? null,
    coreSet: () => ({ active: reg.active(), previous: reg.previous() }),
    loaded: () => store.getState<string[]>(LOADED_KEY, []),

    async restartCore(set) {
      await ctx.supervisor.restartCore(restartArgs(ctx, set));
      setLoaded(loadOrder(set));
    },

    createCandidate(o) {
      return store.insertAdapter({
        id: o.id,
        dream_id: o.dreamId,
        parent_id: o.parentId,
        base_model: ctx.baseModel,
        rank: 16,
        path: adapterDir(ctx, o.id),
        status: 'candidate',
        metrics: o.metrics ?? null,
        created_at: now(),
      });
    },

    setMetrics(id, metrics, palette) {
      return store.updateAdapter(id, { metrics, ...(palette !== undefined ? { palette } : {}) });
    },

    async promote(candidateId) {
      const cand = store.adapter(candidateId);
      if (!cand) throw new DreamNotFoundError(`adapter ${candidateId} not found`);
      const { active, previous } = reg.coreSet();
      const at = now();
      ctx.db.transaction(() => {
        if (previous) store.updateAdapter(previous.id, { status: 'retired' });
        if (active) store.updateAdapter(active.id, { status: 'previous' });
        store.updateAdapter(cand.id, { status: 'active', promoted_at: at });
      })();
      const promoted = store.adapter(cand.id) as Adapter;
      try {
        await reg.restartCore({ active: promoted, previous: active });
      } catch (e) {
        ctx.db.transaction(() => {
          store.updateAdapter(cand.id, { status: cand.status, promoted_at: cand.promoted_at });
          if (active) store.updateAdapter(active.id, { status: 'active' });
          if (previous) store.updateAdapter(previous.id, { status: 'previous' });
        })();
        throw e;
      }
      return promoted;
    },

    async reject(candidateId) {
      store.updateAdapter(candidateId, { status: 'rejected' });
      if (reg.loaded().includes(candidateId)) {
        await reg.restartCore(reg.coreSet());
      }
    },

    async activate(adapterId) {
      const profile = ctx.profile();
      if (!WEIGHT_PROFILES.has(profile)) {
        throw new DreamConflictError(
          `Adapter changes require the standard, lean, or turbo profile (current: ${profile})`,
        );
      }
      const { active, previous } = reg.coreSet();
      if (adapterId === null) {
        // Reset to the base model: every adapter at scale 0 now, then restart without --lora.
        const loaded = reg.loaded();
        if (loaded.length) {
          await ctx.chat.setAdapterScales(scalesFor(loaded, null)).catch((e: unknown) => {
            ctx.log.warn('dream: zeroing adapter scales before reset failed', { err: errorMessage(e) });
          });
        }
        ctx.db.transaction(() => {
          if (previous && active) store.updateAdapter(previous.id, { status: 'retired' });
          if (active) store.updateAdapter(active.id, { status: 'previous' });
        })();
        try {
          await reg.restartCore({ active: null, previous: null });
        } catch (e) {
          ctx.db.transaction(() => {
            if (active) store.updateAdapter(active.id, { status: 'active' });
            if (previous && active) store.updateAdapter(previous.id, { status: 'previous' });
          })();
          if (loaded.length && active) {
            await ctx.chat.setAdapterScales(scalesFor(loaded, active.id)).catch((err: unknown) => {
              ctx.log.warn('dream: restoring adapter scales after failed reset failed', { err: errorMessage(err) });
            });
          }
          throw e;
        }
        emitAdapterChanged(ctx, null);
        return;
      }
      const target = store.adapter(adapterId);
      if (!target) throw new DreamNotFoundError(`adapter ${adapterId} not found`);
      if (target.id === active?.id) return;
      if (target.promoted_at === null || target.status === 'candidate' || target.status === 'rejected') {
        throw new DreamConflictError(`adapter ${adapterId} was never promoted and cannot be activated`);
      }
      if (!existsSync(adapterGguf(ctx, target.id))) {
        throw new DreamConflictError(`adapter ${adapterId} has no GGUF on disk (${adapterGguf(ctx, target.id)})`);
      }
      const loaded = reg.loaded();
      if (previous?.id === target.id && active && loaded.includes(target.id) && loaded.includes(active.id)) {
        // Instant rollback: both adapters are loaded, swap their scales and persist OT_LORA_SCALES
        // so non-adapter restarts (long-context jobs, systemd) do not reload the rolled-back LoRA.
        const nextScales = scalesFor(loaded, target.id);
        await ctx.chat.setAdapterScales(nextScales);
        persistCoreScales(ctx, nextScales);
        ctx.db.transaction(() => {
          store.updateAdapter(active.id, { status: 'previous' });
          store.updateAdapter(target.id, { status: 'active' });
        })();
        emitAdapterChanged(ctx, target.id);
        return;
      }
      const prior = { active, previous, targetStatus: target.status };
      ctx.db.transaction(() => {
        if (previous && previous.id !== target.id) store.updateAdapter(previous.id, { status: 'retired' });
        if (active) store.updateAdapter(active.id, { status: 'previous' });
        store.updateAdapter(target.id, { status: 'active' });
      })();
      try {
        await reg.restartCore({ active: store.adapter(target.id) as Adapter, previous: active });
      } catch (e) {
        ctx.db.transaction(() => {
          store.updateAdapter(target.id, { status: prior.targetStatus });
          if (prior.active) store.updateAdapter(prior.active.id, { status: 'active' });
          if (prior.previous) store.updateAdapter(prior.previous.id, { status: 'previous' });
        })();
        throw e;
      }
      emitAdapterChanged(ctx, target.id);
    },

    async reconcile() {
      const profile = ctx.profile();
      if (!WEIGHT_PROFILES.has(profile)) return;
      const chatUnit = chatUnitForProfile(profile);
      const { active, previous } = reg.coreSet();
      let core: Awaited<ReturnType<typeof ctx.supervisor.status>>[number] | undefined;
      try {
        core = (await ctx.supervisor.status()).find((s) => s.unit === chatUnit);
      } catch (e) {
        ctx.log.warn('dream: engine status unavailable; adapter reconcile skipped', { err: errorMessage(e) });
        return;
      }
      if (core?.state !== 'active') return;
      const reported = (core.adapters ?? [])
        .slice()
        .sort((a, b) => a.id - b.id)
        .map((a) => ({ id: adapterIdOfPath(a.path), scale: a.scale }));
      if (reported.length || core.adapters) setLoaded(reported.map((r) => r.id ?? ''));
      const loaded = reg.loaded();
      const want = active?.id ?? null;
      if (want && !loaded.includes(want)) {
        ctx.log.warn('dream: the core engine does not have the active adapter loaded; restarting it', { active: want });
        await reg.restartCore({ active, previous });
        return;
      }
      const wrong = reported.some((r) => (r.id === want ? r.scale !== 1 : r.scale !== 0));
      if (wrong) {
        ctx.log.info('dream: adapter scales differ from the registry; re-applying', { active: want });
        const nextScales = scalesFor(loaded, want);
        await ctx.chat.setAdapterScales(nextScales);
        persistCoreScales(ctx, nextScales);
      }
    },
  };
  return reg;
}
