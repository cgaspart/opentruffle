import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { awaitActivation, type DreamsOverview, dk } from '../../src/views/dream/data.ts';
import { dreamWorld } from './seed.ts';

/** A query client whose GET /dreams answers from `serverActive()`, observed like the gallery. */
function setup(serverActive: () => string | null) {
  const w = dreamWorld(new Date(2026, 11, 8, 12).getTime());
  let fetches = 0;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const queryFn = async (): Promise<DreamsOverview> => {
    fetches++;
    return { status: { ...w.status, active_adapter_id: serverActive() }, dreams: w.dreams, adapters: w.adapters };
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
});
