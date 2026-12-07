import type { Approval, BusEvent } from '@opentruffle/shared';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodesData } from '../../src/lib/convo-cache.ts';
import { clearDraft, loadDraft, readPref, saveDraft, writePref } from '../../src/lib/drafts.ts';
import { applyEvent, streamingNodeIds } from '../../src/lib/events.ts';
import { qk } from '../../src/lib/query.ts';
import { isActiveRun, useRunStore, useStreamStore } from '../../src/lib/stores.ts';
import { node, thread } from './helpers.ts';

class MemoryStorage {
  map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

const ev = <T extends BusEvent['type']>(type: T, payload: Extract<BusEvent, { type: T }>['payload'], seq = 1) =>
  ({ seq, ts: 0, type, payload }) as BusEvent;

describe('drafts', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal('localStorage', new MemoryStorage());
  });

  it('saves, loads, expires and clears drafts per thread', () => {
    saveDraft(3, { text: 'half a thought', replyTo: 7 }, 1000);
    expect(loadDraft(3, 2000)).toEqual({ text: 'half a thought', replyTo: 7, updatedAt: 1000 });
    expect(loadDraft(4)).toBeNull();
    expect(loadDraft(3, 1000 + 31 * 86_400_000)).toBeNull();
    saveDraft(3, { text: 'again' }, 5);
    clearDraft(3);
    expect(loadDraft(3, 5)).toBeNull();
    saveDraft(5, { text: 'x' }, 5);
    saveDraft(5, { text: '   ' }, 6);
    expect(loadDraft(5, 6)).toBeNull();
  });

  it('survives blocked storage', () => {
    const blocked = () => {
      throw new Error('blocked');
    };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: () => {} });
    expect(() => saveDraft(1, { text: 'x' })).not.toThrow();
    expect(loadDraft(1)).toBeNull();
    expect(readPref('k', 'fallback')).toBe('fallback');
    vi.unstubAllGlobals();
  });

  it('stores typed prefs', () => {
    writePref('composer.run-mode', 'queue');
    expect(readPref('composer.run-mode', 'steer')).toBe('queue');
  });
});

describe('applyEvent', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient();
    useStreamStore.getState().clearAll();
    useRunStore.setState({ byThread: {} });
  });

  const seedNodes = (...ids: number[]): NodesData => ({
    pages: [{ nodes: ids.map((id) => node({ id })), has_more: false }],
    pageParams: [null],
  });

  it('patches nodes and clears stream buffers on completion', () => {
    qc.setQueryData(qk.nodes(0), seedNodes(1));
    const streaming = node({ id: 2, role: 'assistant', status: 'streaming', run_id: 'r' });
    applyEvent(qc, ev('node.created', { node: streaming }));
    applyEvent(qc, ev('node.delta', { node_id: 2, run_id: 'r', channel: 'text', delta: 'Hel' }));
    applyEvent(qc, ev('node.delta', { node_id: 2, run_id: 'r', channel: 'text', delta: 'lo' }));
    applyEvent(qc, ev('node.delta', { node_id: 2, run_id: 'r', channel: 'progress', delta: 'one' }));
    applyEvent(qc, ev('node.delta', { node_id: 2, run_id: 'r', channel: 'progress', delta: 'two' }));
    expect(useStreamStore.getState().buffers[2]).toMatchObject({ text: 'Hello', progress: 'two' });
    expect(streamingNodeIds(qc)).toEqual([2]);
    applyEvent(qc, ev('node.completed', { node: { ...streaming, status: 'ok', content: 'Hello' } }));
    expect(useStreamStore.getState().buffers[2]).toBeUndefined();
    expect(qc.getQueryData<NodesData>(qk.nodes(0))!.pages[0]!.nodes.map((n) => n.content)).toEqual(['', 'Hello']);
  });

  it('tracks run status without letting an old run clobber a newer one', () => {
    applyEvent(qc, ev('run.status', { run_id: 'a', thread_id: 0, trigger: 'user', status: 'running' }));
    expect(isActiveRun(useRunStore.getState().byThread[0])).toBe(true);
    applyEvent(qc, ev('run.status', { run_id: 'b', thread_id: 0, trigger: 'user', status: 'queued' }));
    applyEvent(qc, ev('run.status', { run_id: 'a', thread_id: 0, trigger: 'user', status: 'ok' }));
    expect(useRunStore.getState().byThread[0]).toMatchObject({ runId: 'b', status: 'queued' });
    applyEvent(qc, ev('run.status', { run_id: 'b', thread_id: 0, trigger: 'user', status: 'error', error: 'x' }));
    expect(useRunStore.getState().byThread[0]).toMatchObject({ status: 'error', error: 'x' });
  });

  it('upserts threads and caches approvals', () => {
    qc.setQueryData(qk.threads, [thread({ id: 1 })]);
    applyEvent(qc, ev('thread.updated', { thread: thread({ id: 1, unread_count: 3 }) }));
    applyEvent(qc, ev('thread.updated', { thread: thread({ id: 4 }) }));
    const list = qc.getQueryData<{ id: number; unread_count: number }[]>(qk.threads)!;
    expect(list.map((t) => [t.id, t.unread_count])).toEqual([
      [1, 3],
      [4, 0],
    ]);
    const approval = {
      id: 'apr_1',
      run_id: 'r',
      thread_id: 0,
      node_id: 5,
      card_id: null,
      tool: 'opentable.main.book_table',
      args: {},
      connection_id: null,
      reason: null,
      reviewer_verdict: null,
      state: 'pending',
      created_at: 0,
      decided_at: null,
    } as unknown as Approval;
    applyEvent(qc, ev('approval.created', { approval }));
    expect(qc.getQueryData<Approval>(qk.approval('apr_1'))?.state).toBe('pending');
  });
});
