import type { AdapterRegistry } from './adapters.js';
import { type DreamContext, ENGINES_STOPPED_KEY, type StoppedEnginesMarker, shouldManageRerank } from './context.js';
import { errorMessage } from './util.js';

export interface EnginesToRestore {
  core: boolean;
  embed: boolean;
  rerank: boolean;
}

const pendingRecovery = (ctx: DreamContext) =>
  ctx.store.getState<StoppedEnginesMarker | null>(ENGINES_STOPPED_KEY, null);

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
  await ctx.supervisor.stop('ot-llm-core');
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
  if (!pendingRecovery(ctx)) {
    const at = ctx.clock.now();
    ctx.store.setState(
      ENGINES_STOPPED_KEY,
      { by: 'dream', rerank: engines.rerank, at } satisfies StoppedEnginesMarker,
      at,
    );
  }
  const failures: string[] = [];
  const attempt = async (name: string, start: () => Promise<void>) => {
    try {
      await start();
    } catch (e) {
      failures.push(`the ${name} engine did not restart (${errorMessage(e)})`);
    }
  };
  if (engines.core) await attempt('core', () => registry.restartCore(registry.coreSet()));
  if (engines.embed) await attempt('embedding', () => ctx.supervisor.start('ot-llm-embed'));
  if (engines.rerank) await attempt('rerank', () => ctx.supervisor.start('ot-llm-rerank'));
  if (failures.length) throw new Error(failures.join('. '));
  ctx.store.setState(ENGINES_STOPPED_KEY, null, ctx.clock.now());
}
