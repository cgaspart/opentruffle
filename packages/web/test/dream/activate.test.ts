import type { DreamMode } from '@opentruffle/shared';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { awaitActivation, cancelActivationPolling, type DreamsOverview, dk } from '../../src/views/dream/data.ts';
import { dreamWorld } from './seed.ts';

/** A query client whose GET /dreams answers from `serverActive()`, observed like the gallery. */
function setup(serverActive: () => string | null, o: { mode?: DreamMode; failOnCall?: number } = {}) {
  const w = dreamWorld(new Date(2026, 11, 8, 12).getTime());
  let fetches = 0;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const queryFn = async (): Promise<DreamsOverview> => {
    fetches++;
    if (o.failOnCall && fetches >= o.failOnCall) throw new Error('box unreachable');
    return {
      status: { ...w.status, mode: o.mode ?? 'weights', active_adapter_id: serverActive() },
      dreams: w.dreams,
      adapters: w.adapters,
    };
  };
  const observer = new QueryObserver(qc, { queryKey: dk.overview, queryFn });
  const unsubscribe = observer.subscribe(() => {});
  return { qc, w, fetches: () => fetches, unsubscribe };
}

const noSleep = async () => {};

describe('awaitActivation (a rollback lands after its 202)', () => {
  it('refetches until the box reports the rolled-back adapter, then refreshes the adapters', async () => {
    let active = 'a-new';
    let calls = 0;
    const { qc, fetches } = setup(() => {
      // The swap lands on the third look.
      if (++calls >= 3) active = 'a-old';
      return active;
    });
    await qc.refetchQueries({ queryKey: dk.overview });
    expect(qc.getQueryData<DreamsOverview>(dk.overview)?.status.active_adapter_id).toBe('a-new');

    expect(await awaitActivation(qc, 'a-old', { sleep: noSleep })).toBe(true);
    expect(qc.getQueryData<DreamsOverview>(dk.overview)?.status.active_adapter_id).toBe('a-old');
    expect(fetches()).toBeGreaterThanOrEqual(3);
  });

  it('waits for a reset to the base model too (null)', async () => {
    let calls = 0;
    const { qc } = setup(() => (++calls >= 2 ? null : 'a-new'));
    await qc.refetchQueries({ queryKey: dk.overview });
    expect(await awaitActivation(qc, null, { sleep: noSleep })).toBe(true);
    expect(qc.getQueryData<DreamsOverview>(dk.overview)?.status.active_adapter_id).toBeNull();
  });

  it('gives up after the limit when the activation never lands', async () => {
    const { qc } = setup(() => 'a-new');
    await qc.refetchQueries({ queryKey: dk.overview });
    expect(await awaitActivation(qc, 'a-old', { sleep: noSleep, limitMs: 0 })).toBe(false);
  });

  it('stops when nothing shows the overview any more', async () => {
    const { qc, fetches, unsubscribe } = setup(() => 'a-new');
    await qc.refetchQueries({ queryKey: dk.overview });
    unsubscribe();
    const before = fetches();
    expect(await awaitActivation(qc, 'a-old', { sleep: noSleep })).toBe(false);
    expect(fetches()).toBe(before);
  });

  it('skips polling when adapters do not serve under the current profile (N-MD-21)', async () => {
    const { qc, fetches } = setup(() => 'a-new', { mode: 'disabled_profile' });
    await qc.refetchQueries({ queryKey: dk.overview });
    const before = fetches();
    expect(await awaitActivation(qc, 'a-old', { sleep: noSleep })).toBe(false);
    expect(fetches()).toBe(before);
  });

  it('stops immediately on fetch error instead of looping for 120 s (N-MD-21)', async () => {
    const { qc, fetches } = setup(() => 'a-new', { failOnCall: 2 });
    await qc.refetchQueries({ queryKey: dk.overview });
    expect(await awaitActivation(qc, 'a-old', { sleep: noSleep })).toBe(false);
    expect(fetches()).toBe(2);
  });

  it('cancels an older polling loop when a newer activation or cancel starts (N-MD-21)', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const { qc, fetches } = setup(() => 'a-new');
    await qc.refetchQueries({ queryKey: dk.overview });
    const before = fetches();
    const first = awaitActivation(qc, 'a-old', { sleep: () => gate });
    // Cancel via generation bump before the first sleep resolves.
    cancelActivationPolling();
    releaseFirst();
    expect(await first).toBe(false);
    expect(fetches()).toBe(before);
  });

  it('honors AbortSignal immediately (N-MD-21)', async () => {
    const ac = new AbortController();
    ac.abort();
    const { qc, fetches } = setup(() => 'a-new');
    await qc.refetchQueries({ queryKey: dk.overview });
    const before = fetches();
    expect(await awaitActivation(qc, 'a-old', { sleep: noSleep, signal: ac.signal })).toBe(false);
    expect(fetches()).toBe(before);
  });
});
