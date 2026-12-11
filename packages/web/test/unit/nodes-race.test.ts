import type { BusEvent, Node } from '@opentruffle/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { findNode, type NodesData, type NodesPage } from '../../src/lib/convo-cache.ts';
import { applyEvent } from '../../src/lib/events.ts';
import { createQueryClient, qk } from '../../src/lib/query.ts';
import { useStreamStore } from '../../src/lib/stores.ts';
import { node } from './helpers.ts';

/**
 * A thread's messages are fetched while the event stream is live: what the stream delivered in the
 * meantime must survive the response, whose copy the box may have read before it happened.
 */
describe('events that arrive while a thread is being fetched', () => {
  let qc = createQueryClient();
  beforeEach(() => {
    qc = createQueryClient();
    useStreamStore.getState().clearAll();
  });

  const event = (type: 'node.created' | 'node.completed', n: Node) =>
    applyEvent(qc, { seq: 1, ts: 0, type, payload: { node: n } } as BusEvent);
  const cached = (id: number) => findNode(qc.getQueryData<NodesData>(qk.nodes(0)), id);

  /** Start fetching thread 0; the response is whatever `resolve` is given. */
  function fetchThread() {
    let resolve!: (nodes: Node[]) => void;
    let reject!: (err: Error) => void;
    const response = new Promise<NodesPage>((ok, fail) => {
      resolve = (nodes) => ok({ nodes, has_more: false });
      reject = fail;
    });
    const done = qc.fetchInfiniteQuery({
      queryKey: qk.nodes(0),
      initialPageParam: null as number | null,
      queryFn: () => response,
      getNextPageParam: () => undefined,
      retry: false,
    });
    return { resolve, reject, done };
  }

  const load = async (...nodes: Node[]) => {
    const f = fetchThread();
    f.resolve(nodes);
    await f.done;
    await qc.invalidateQueries({ queryKey: qk.nodes(0) });
  };

  const user = node({ id: 1, role: 'user' });
  const streaming = node({ id: 2, role: 'assistant', status: 'streaming', content: 'Hi' });
  const complete = node({ id: 2, role: 'assistant', status: 'ok', content: 'Hi there' });

  it('keeps a reply that finished after the box read the snapshot', async () => {
    await load(user);
    const f = fetchThread();
    event('node.created', { ...streaming, content: '' });
    event('node.completed', complete);
    f.resolve([user, streaming]);
    await f.done;
    expect(cached(2)).toMatchObject({ status: 'ok', content: 'Hi there' });
  });

  it('keeps a reply the snapshot does not have yet, on the first load too', async () => {
    const f = fetchThread();
    event('node.completed', complete);
    f.resolve([user]);
    await f.done;
    expect(cached(1)).toBeDefined();
    expect(cached(2)).toMatchObject({ status: 'ok', content: 'Hi there' });
  });

  it('prefers the snapshot of a reply that is still being written', async () => {
    await load(user);
    const f = fetchThread();
    event('node.created', { ...streaming, content: '' });
    f.resolve([user, streaming]);
    await f.done;
    expect(cached(2)).toMatchObject({ status: 'streaming', content: 'Hi' });
  });

  it('forgets what arrived during a fetch that failed or ended', async () => {
    await load(user);
    const failed = fetchThread();
    event('node.completed', complete);
    failed.reject(new Error('offline'));
    await expect(failed.done).rejects.toThrow('offline');

    const edited = { ...complete, content: 'Hi there, edited' };
    await load(user, edited);
    expect(cached(2)).toMatchObject({ content: 'Hi there, edited' });
  });

  it('does not bring the previous session back after sign-out', async () => {
    const f = fetchThread();
    f.done.catch(() => {});
    event('node.completed', complete);
    qc.clear();
    const next = fetchThread();
    next.resolve([user]);
    await next.done;
    expect(cached(2)).toBeUndefined();
  });
});
