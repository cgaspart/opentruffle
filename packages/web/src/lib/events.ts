import type { Approval, BusEvent, EventType, Node, Thread } from '@opentruffle/shared';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { api } from './api';
import { type NodesData, replaceNodeIfPresent, upsertNode, upsertThread } from './convo-cache';
import { qk } from './query';
import { createEventStream, EventHub, type EventStream } from './sse';
import { useConnectionStore, useRunStore, useStreamStore } from './stores';
import { toast } from './toast';

/**
 * The normalised event store (§5.1): one SSE connection whose events patch the TanStack Query
 * caches. Views that need other event types (Home cards, Dream progress, Map updates) subscribe
 * with `useEvent` instead of opening their own connection.
 */

export const hub = new EventHub();

/** Subscribe a component to one event type (or '*') for its lifetime. */
export function useEvent<T extends EventType>(type: T | '*', fn: (e: BusEvent<T>) => void): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => hub.on<T>(type, (e) => ref.current(e)), [type]);
}

function patchNode(qc: QueryClient, node: Node) {
  qc.setQueryData<NodesData>(qk.nodes(node.thread_id), (d) => (d ? upsertNode(d, node) : d));
  if (qc.getQueryData(qk.node(node.id))) qc.setQueryData(qk.node(node.id), node);
}

/** Apply one event to the caches and stores. Exported for tests. */
export function applyEvent(qc: QueryClient, e: BusEvent): void {
  switch (e.type) {
    case 'thread.updated': {
      const t: Thread = e.payload.thread;
      qc.setQueryData<Thread[]>(qk.threads, (list) => (list ? upsertThread(list, t) : list));
      if (t.running === false) {
        const cur = useRunStore.getState().byThread[t.id];
        if (cur && cur.runId === '' && cur.status === 'running') {
          useRunStore.getState().setRun(t.id, { runId: '', status: 'ok', error: null });
        }
      } else if (t.running === true) {
        useRunStore.getState().seed(t.id, true);
      }
      break;
    }
    case 'node.created':
    case 'node.updated':
      patchNode(qc, e.payload.node);
      break;
    case 'node.completed':
      patchNode(qc, e.payload.node);
      useStreamStore.getState().clear(e.payload.node.id);
      break;
    case 'node.delta':
      useStreamStore.getState().append(e.payload.node_id, e.payload.channel, e.payload.delta);
      break;
    case 'run.status':
      useRunStore.getState().setRun(e.payload.thread_id, {
        runId: e.payload.run_id,
        status: e.payload.status,
        error: e.payload.error ?? null,
      });
      break;
    case 'approval.created':
    case 'approval.decided': {
      const a: Approval = e.payload.approval;
      qc.setQueryData(qk.approval(a.id), a);
      break;
    }
    case 'notification':
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        const { title, body, link } = e.payload;
        toast.info(title, { body, ...(link ? { link } : {}) });
      }
      break;
    case 'ambient.state':
      useConnectionStore.getState().setAmbient(e.payload.state);
      break;
    default:
      break;
  }
}

/** Nodes that were mid-stream in any loaded thread. */
export function streamingNodeIds(qc: QueryClient): number[] {
  const ids: number[] = [];
  for (const [, data] of qc.getQueriesData<NodesData>({ queryKey: ['nodes'] })) {
    for (const p of data?.pages ?? []) for (const n of p.nodes) if (n.status === 'streaming') ids.push(n.id);
  }
  return ids;
}

/**
 * After a reconnect, deltas sent while we were away are gone (they are never persisted), so
 * re-read every node that was streaming (§3.4: `GET /nodes/:id` includes buffered content).
 */
export async function resyncAfterReconnect(qc: QueryClient): Promise<void> {
  const ids = streamingNodeIds(qc);
  await Promise.all(
    ids.map(async (id) => {
      try {
        const { node } = await api.call('GET /nodes/:id', { params: { id } });
        useStreamStore.getState().clear(id);
        qc.setQueryData<NodesData>(qk.nodes(node.thread_id), (d) => replaceNodeIfPresent(d, node));
      } catch {
        // the node may have been removed (hard reset); a thread refetch below covers it
      }
    }),
  );
  await qc.invalidateQueries({ queryKey: qk.threads });
}

let stream: EventStream | null = null;

/** Open the app-wide stream (idempotent). Returns a stop function. */
export function startEvents(qc: QueryClient): () => void {
  if (!stream) {
    stream = createEventStream({
      onEvent: (e) => {
        applyEvent(qc, e);
        hub.emit(e);
      },
      onStatus: (s) => useConnectionStore.getState().setStream(s),
      onReconnect: () => {
        void resyncAfterReconnect(qc);
      },
    });
  }
  const s = stream;
  s.start();
  const online = () => {
    useConnectionStore.getState().setOnline(true);
    s.reconnect();
  };
  const offline = () => useConnectionStore.getState().setOnline(false);
  window.addEventListener('online', online);
  window.addEventListener('offline', offline);
  return () => {
    window.removeEventListener('online', online);
    window.removeEventListener('offline', offline);
    s.stop();
  };
}

/** Re-open after a fresh login (the stream stops itself on 401). */
export function restartEvents(): void {
  stream?.reconnect();
}
