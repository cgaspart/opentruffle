import type { Approval, BusEvent } from '@opentruffle/shared';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applySendResult } from '../../src/lib/convo.ts';
import { type NodesData, unreadTotal } from '../../src/lib/convo-cache.ts';
import { clearDraft, loadDraft, readPref, saveDraft, writePref } from '../../src/lib/drafts.ts';
import { CURSOR_MAX_AGE_MS, createCursorWriter, loadCursor } from '../../src/lib/event-cursor.ts';
import { applyEvent, streamingNodeIds } from '../../src/lib/events.ts';
import { qk } from '../../src/lib/query.ts';
import { isActiveRun, useRunStore, useStreamStore, useUiStore } from '../../src/lib/stores.ts';
import { useToastStore } from '../../src/lib/toast.ts';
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
    useRunStore.setState({ byThread: {}, finished: [] });
    useUiStore.setState({ viewingThreadId: null });
    useToastStore.setState({ toasts: [] });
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

  it('lets the first real run event replace a seeded placeholder', () => {
    // A page load during a run seeds `{ runId: '', running }` from Thread.running.
    useRunStore.getState().seed(0, true);
    applyEvent(qc, ev('run.status', { run_id: 'r1', thread_id: 0, trigger: 'user', status: 'error', error: 'boom' }));
    expect(useRunStore.getState().byThread[0]).toMatchObject({ runId: 'r1', status: 'error', error: 'boom' });
  });

  it('toasts a failed run only when it is in another thread', () => {
    useUiStore.setState({ viewingThreadId: 0 });
    applyEvent(qc, ev('run.status', { run_id: 'r1', thread_id: 0, trigger: 'user', status: 'error', error: 'x' }));
    expect(useToastStore.getState().toasts).toHaveLength(0);
    applyEvent(qc, ev('run.status', { run_id: 'r2', thread_id: 3, trigger: 'user', status: 'timeout' }));
    applyEvent(qc, ev('run.status', { run_id: 'r3', thread_id: -1, trigger: 'proactive', status: 'error' }));
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ title: 'A reply took too long', link: '/convo/3', tone: 'error' });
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

describe('run store: send response vs stream ordering', () => {
  beforeEach(() => useRunStore.setState({ byThread: {}, finished: [] }));

  it('marks a new run queued when the POST answers first', () => {
    useRunStore.getState().noteQueued(0, 'r1');
    expect(useRunStore.getState().byThread[0]).toMatchObject({ runId: 'r1', status: 'queued' });
    useRunStore.getState().setRun(0, { runId: 'r1', status: 'running', error: null });
    useRunStore.getState().setRun(0, { runId: 'r1', status: 'ok', error: null });
    expect(isActiveRun(useRunStore.getState().byThread[0])).toBe(false);
  });

  it('does not resurrect a run whose terminal status arrived before the POST response', () => {
    useRunStore.getState().setRun(0, { runId: 'r1', status: 'running', error: null });
    useRunStore.getState().setRun(0, { runId: 'r1', status: 'error', error: 'engine down' });
    useRunStore.getState().noteQueued(0, 'r1');
    expect(useRunStore.getState().byThread[0]).toMatchObject({ runId: 'r1', status: 'error' });
    // Even when another thread's event made it the only record.
    useRunStore.setState({ byThread: {} });
    useRunStore.getState().noteQueued(0, 'r1');
    expect(useRunStore.getState().byThread[0]).toBeUndefined();
  });

  it('leaves an active run alone (steer and queue answer with the running run)', () => {
    useRunStore.getState().setRun(0, { runId: 'r1', status: 'running', error: null });
    useRunStore.getState().noteQueued(0, 'r2');
    expect(useRunStore.getState().byThread[0]).toMatchObject({ runId: 'r1', status: 'running' });
  });
});

describe('applySendResult', () => {
  const sent = node({ id: 500, content: 'from the Ask bar' });

  it('does not create a thread cache that would hide the history', async () => {
    const qc = new QueryClient();
    const fetchNode = vi.fn(async () => sent);
    await applySendResult(qc, 0, { node_id: 500, run_id: 'r9' }, fetchNode);
    expect(qc.getQueryData(qk.nodes(0))).toBeUndefined();
    expect(fetchNode).not.toHaveBeenCalled();
  });

  it('patches the sent message into a loaded thread', async () => {
    const qc = new QueryClient();
    qc.setQueryData<NodesData>(qk.nodes(0), {
      pages: [{ nodes: [node({ id: 499 })], has_more: true }],
      pageParams: [null],
    });
    await applySendResult(qc, 0, { node_id: 500, run_id: 'r9' }, async () => sent);
    const data = qc.getQueryData<NodesData>(qk.nodes(0))!;
    expect(data.pages[0]!.nodes.map((n) => n.id)).toEqual([499, 500]);
    expect(data.pages[0]!.has_more).toBe(true);
  });
});

describe('event cursor', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal('localStorage', new MemoryStorage());
  });

  it('saves throttled, flushes, and ignores stale or malformed cursors', () => {
    let now = 1_000_000;
    const w = createCursorWriter(() => now);
    w.note(5);
    expect(loadCursor(now)).toBe(5);
    now += 100;
    w.note(6);
    expect(loadCursor(now)).toBe(5);
    w.flush();
    expect(loadCursor(now)).toBe(6);
    expect(loadCursor(now + CURSOR_MAX_AGE_MS + 1)).toBeUndefined();
    localStorage.setItem('ot.events.cursor', '{"seq":"x"}');
    expect(loadCursor(now)).toBeUndefined();
    w.note(9);
    w.reset();
    expect(loadCursor(now)).toBeUndefined();
  });
});

describe('unreadTotal', () => {
  it('counts only conversations the drawer lists', () => {
    const list = [
      thread({ id: 0, kind: 'main', unread_count: 1 }),
      thread({ id: -1, kind: 'bulletin', unread_count: 7 }),
      thread({ id: -2, kind: 'system', unread_count: 3 }),
      thread({ id: 1, unread_count: 2 }),
      thread({ id: 2, unread_count: 4, hidden: true }),
    ];
    expect(unreadTotal(list)).toBe(3);
    expect(unreadTotal(list, 1)).toBe(1);
    expect(unreadTotal(undefined)).toBe(0);
  });
});
