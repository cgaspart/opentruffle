import type { AdapterRegistry } from './adapters.js';
import {
  chatUnitForProfile,
  type DreamContext,
  ENGINES_STOPPED_KEY,
  type StoppedEnginesMarker,
  shouldManageRerank,
} from './context.js';
import { errorMessage } from './util.js';

export type EnginesToRestore = NonNullable<StoppedEnginesMarker['pending']>;

const pendingRecovery = (ctx: DreamContext) =>
  ctx.store.getState<StoppedEnginesMarker | null>(ENGINES_STOPPED_KEY, null);

/** A supervised desktop has no appliance boot unit. Select the saved profile on each clean start,
 * after checking for interrupted training, never from a stale dependency in the desktop service. */
export async function startDesktopEngines(ctx: DreamContext) {
  // A desktop with a sealed vault runs with dev=false, just like an appliance.
  const desktop = ctx.config.dev || process.env.OT_UPDATE_UNIT?.startsWith('user:');
  if (!desktop || ctx.config.engines.supervisor !== 'systemd') return;
  const chat = chatUnitForProfile(ctx.profile());
  const states = await ctx.supervisor.status();
  for (const unit of [chat, 'ot-llm-embed'] as const) {
    if (states.some((s) => s.unit === unit && s.state === 'active')) continue;
    try {
      await ctx.supervisor.start(unit);
    } catch (e) {
      ctx.log.error('dream: desktop engine failed to start', { unit, err: errorMessage(e) });
    }
  }
}

/** Record intent before touching the engines. A stop that throws may already have taken its unit down. */
export async function stopEngines(ctx: DreamContext, by: StoppedEnginesMarker['by'], stopped: EnginesToRestore) {
  const previous = pendingRecovery(ctx);
  // An optional reranker left down by an earlier failure no longer appears in the active units.
  const rerank = previous?.rerank || (await shouldManageRerank(ctx));
  const at = ctx.clock.now();
  ctx.store.setState(ENGINES_STOPPED_KEY, { by, rerank, at } satisfies StoppedEnginesMarker, at);
  stopped.core = true;
  stopped.embed = previous !== null;
  stopped.rerank = previous?.rerank ?? false;
  await ctx.supervisor.stop(chatUnitForProfile(ctx.profile()));
  stopped.embed = true;
  await ctx.supervisor.stop('ot-llm-embed');
  if (rerank) {
    stopped.rerank = true;
    await ctx.supervisor.stop('ot-llm-rerank').catch((e: unknown) => {
      ctx.log.warn('dream: rerank engine stop skipped', { err: errorMessage(e) });
    });
  }
}

/**
 * Restore each engine even if an earlier one failed. Only a complete recovery can clear the
 * durable marker. The supervisor waits for health and serialises starts against the memory budget.
 */
export async function restoreEngines(ctx: DreamContext, registry: AdapterRegistry, engines: EnginesToRestore) {
  if (!engines.core && !engines.embed && !engines.rerank) return;
  // Interrupted nights from older versions and a candidate left loaded after evals may lack a marker.
  let marker = pendingRecovery(ctx);
  if (!marker) {
    const at = ctx.clock.now();
    marker = { by: 'dream', rerank: engines.rerank, at };
    ctx.store.setState(ENGINES_STOPPED_KEY, marker, at);
  }
  const failures: string[] = [];
  const pending = { ...engines };
  const attempt = async (key: keyof EnginesToRestore, start: () => Promise<void>) => {
    if (!engines[key]) return;
    try {
      await start();
      pending[key] = false;
    } catch (e) {
      const name = key === 'embed' ? 'embedding' : key;
      failures.push(`the ${name} engine did not restart (${errorMessage(e)})`);
    }
  };
  await attempt('core', () => registry.restartCore(registry.coreSet()));
  await attempt('embed', () => ctx.supervisor.start('ot-llm-embed'));
  await attempt('rerank', () => ctx.supervisor.start('ot-llm-rerank'));
  if (failures.length) {
    ctx.store.setState(ENGINES_STOPPED_KEY, { ...marker, pending }, ctx.clock.now());
    throw new Error(failures.join('. '));
  }
  ctx.store.setState(ENGINES_STOPPED_KEY, null, ctx.clock.now());
}
