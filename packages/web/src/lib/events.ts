import {
  type Approval,
  type BusEvent,
  type EventType,
  type Node,
  type ServerTask,
  type ServerTaskDetailResponse,
  THREAD_IDS,
  type Thread,
} from '@opentruffle/shared';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { api, notifyUnauthorized } from './api';
import { findNode, type NodesData, replaceNodeIfPresent, upsertNode, upsertThread } from './convo-cache';
import { clearCursor, createCursorWriter, loadCursor } from './event-cursor';
import { noteLiveNode } from './live-nodes';
import { qk } from './query';
import { createEventStream, EventHub, type EventStream } from './sse';
import { isTerminalRunStatus, useConnectionStore, useRunStore, useStreamStore, useUiStore } from './stores';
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
  noteLiveNode(qc, node);
  qc.setQueryData<NodesData>(qk.nodes(node.thread_id), (d) => {
    if (!d) return d;
    const existing = findNode(d, node.id);
    // Never downgrade a node that has already reached a terminal status.
    if (existing && existing.status !== 'streaming' && node.status === 'streaming') return d;
    return upsertNode(d, node);
  });
  const existingSingle = qc.getQueryData<Node>(qk.node(node.id));
  if (existingSingle && !(existingSingle.status !== 'streaming' && node.status === 'streaming')) {
    qc.setQueryData(qk.node(node.id), node);
  }
}

/**
 * While a cold start replays from a saved cursor, the backlog arrives in a burst right after the
 * stream opens. Those events update caches as usual, but must not raise toasts for things that
 * happened while the app was closed (push already told the person).
 */
let quietUntil = 0;
const catchingUp = () => Date.now() < quietUntil;
/** True while a cold-start replay backlog is (probably) still arriving. */
export const isCatchingUp = (): boolean => catchingUp();

/** Path of a thread's Convo screen. */
export const convoPath = (threadId: number): string => (threadId === 0 ? '/convo' : `/convo/${threadId}`);

const RUN_FAILURE: Partial<Record<string, string>> = {
  error: 'A reply failed',
  timeout: 'A reply took too long',
  fence_lost: 'A reply was cut off',
};

/** Forget the private chat's last run: its status is never replayed, so it can be out of date. */
function forgetPrivateRun(): void {
  useRunStore.setState((s) => {
    const { [THREAD_IDS.private]: _, ...byThread } = s.byThread;
    return { byThread };
  });
}

/** Apply one event to the caches and stores. Exported for tests. */
export function applyEvent(qc: QueryClient, e: BusEvent): void {
  switch (e.type) {
    case 'thread.updated': {
      const t: Thread = e.payload.thread;
      // The private chat was wiped (here, on another device, or after an idle hour).
      if (t.id === THREAD_IDS.private && t.latest_node_id === null) {
        forgetPrivateRun();
        void qc.resetQueries({ queryKey: qk.nodes(t.id) });
      }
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
      patchNode(qc, e.payload.node);
      if (e.payload.node.status === 'streaming' && catchingUp()) {
        void resyncNode(qc, e.payload.node.id);
      }
      break;
    case 'node.updated':
      patchNode(qc, e.payload.node);
      if (e.payload.node.status !== 'streaming') {
        useStreamStore.getState().clear(e.payload.node.id);
      }
      break;
    case 'node.completed':
      patchNode(qc, e.payload.node);
      useStreamStore.getState().clear(e.payload.node.id);
      break;
    case 'node.delta':
      useStreamStore.getState().append(e.payload.node_id, e.payload.channel, e.payload.delta);
      break;
    case 'run.status': {
      const p = e.payload;
      useRunStore.getState().setRun(p.thread_id, { runId: p.run_id, status: p.status, error: p.error ?? null });
      // Convo shows failures of the thread on screen inline; a person-started run failing in
      // another thread gets a toast that opens it.
      const title = RUN_FAILURE[p.status];
      if (
        title &&
        isTerminalRunStatus(p.status) &&
        p.trigger === 'user' &&
        p.thread_id !== useUiStore.getState().viewingThreadId &&
        !catchingUp()
      ) {
        toast.error(title, { body: p.error ?? 'Open the conversation to try again.', link: convoPath(p.thread_id) });
      }
      break;
    }
    case 'approval.created':
    case 'approval.decided': {
      const a: Approval = e.payload.approval;
      qc.setQueryData(qk.approval(a.id), a);
      break;
    }
    case 'notification':
      if ((typeof document === 'undefined' || document.visibilityState === 'visible') && !catchingUp()) {
        const { title, body, link } = e.payload;
        toast.info(title, { body, ...(link ? { link } : {}) });
      }
      break;
    case 'ambient.state':
      useConnectionStore.getState().setAmbient(e.payload.state);
      break;
    case 'app.installed':
    case 'app.updated':
      void qc.invalidateQueries({ queryKey: qk.toolIcons });
      break;
    case 'server_task.updated': {
      const task: ServerTask = e.payload.task;
      qc.setQueryData<ServerTaskDetailResponse | undefined>(qk.serverTask(task.id), (cur) =>
        cur ? { ...cur, task } : cur,
      );
      if (task.parent_task_id) {
        qc.setQueryData<ServerTaskDetailResponse | undefined>(qk.serverTask(task.parent_task_id), (cur) => {
          if (!cur) return cur;
          const idx = cur.children.findIndex((c) => c.id === task.id);
          const children = idx >= 0 ? cur.children.map((c, i) => (i === idx ? task : c)) : [...cur.children, task];
          return { ...cur, children };
        });
      }
      // On persisted state transitions (non-ephemeral), refresh full detail (steps, file changes, verification).
      if (!e.ephemeral) {
        void qc.invalidateQueries({ queryKey: qk.serverTask(task.id) });
        if (task.parent_task_id) void qc.invalidateQueries({ queryKey: qk.serverTask(task.parent_task_id) });
        void qc.invalidateQueries({ queryKey: qk.serverTasks });
      }
      break;
    }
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

async function resyncNode(qc: QueryClient, id: number): Promise<void> {
  try {
    const { node } = await api.call('GET /nodes/:id', { params: { id } });
    let replaced = false;
    qc.setQueryData<NodesData>(qk.nodes(node.thread_id), (d) => {
      const existing = findNode(d, node.id);
      if (!existing) return d;
      // Never overwrite a node that already reached a terminal state over live SSE.
      if (existing.status !== 'streaming' && node.status === 'streaming') return d;
      replaced = true;
      return replaceNodeIfPresent(d, node);
    });
    if (replaced) {
      useStreamStore.getState().clear(id);
      const existingSingle = qc.getQueryData<Node>(qk.node(node.id));
      if (existingSingle && !(existingSingle.status !== 'streaming' && node.status === 'streaming')) {
        qc.setQueryData(qk.node(node.id), node);
      }
    }
  } catch {
    // the node may have been removed (hard reset); a thread refetch covers it
  }
}

/**
 * After a reconnect, deltas sent while we were away are gone (they are never persisted), so
 * re-read every node that was streaming (§3.4: `GET /nodes/:id` includes buffered content).
 */
export async function resyncAfterReconnect(qc: QueryClient): Promise<void> {
  const ids = streamingNodeIds(qc);
  await Promise.all(ids.map((id) => resyncNode(qc, id)));
  // The private chat's events are never stored, so the stream cannot replay the ones missed.
  forgetPrivateRun();
  void qc.invalidateQueries({ queryKey: qk.nodes(THREAD_IDS.private) });
  await qc.invalidateQueries({ queryKey: qk.threads });
}

/**
 * First open of the stream. Views fetch their snapshots in parallel with the stream, so an event
 * emitted after a snapshot was taken but before the stream subscribed is lost (a `node.completed`
 * leaving a caret forever, a `run.status` leaving the composer on Stop). Refetch whatever is
 * loaded or loading now that the stream is live: anything newer arrives over SSE.
 */
export async function resyncAfterFirstOpen(qc: QueryClient): Promise<void> {
  await Promise.all([qc.invalidateQueries({ queryKey: ['nodes'] }), qc.invalidateQueries({ queryKey: qk.threads })]);
}

let stream: EventStream | null = null;
const cursor = createCursorWriter();
/** Hidden for at least this long (two missed keep-alives): assume the connection did not survive. */
const RESUME_RECONNECT_MS = 30_000;

/** Open the app-wide stream (idempotent). Returns a stop function. */
export function startEvents(qc: QueryClient): () => void {
  if (!stream) {
    const since = loadCursor();
    const created = createEventStream({
      ...(since !== undefined ? { since } : {}),
      onEvent: (e) => {
        applyEvent(qc, e);
        hub.emit(e);
      },
      onSeq: (seq) => cursor.note(seq),
      onCursorReset: () => cursor.reset(),
      onStatus: (s) => {
        useConnectionStore.getState().setStream(s);
        if (s === 'unauthorized') {
          cursor.reset();
          if (stream === created) stream = null;
          notifyUnauthorized('GET /events');
        }
      },
      onOpen: ({ reconnect, resumed }) => {
        if (resumed) quietUntil = Date.now() + 2000;
        if (reconnect) {
          void resyncAfterReconnect(qc);
          return;
        }
        void resyncAfterFirstOpen(qc);
      },
    });
    stream = created;
  }
  const s = stream;
  s.start();
  const online = () => {
    useConnectionStore.getState().setOnline(true);
    s.reconnect();
  };
  const offline = () => useConnectionStore.getState().setOnline(false);
  // A phone drops the connection of a suspended app without telling the page, and timers (the
  // stream's idle check included) do not run while it sleeps. Back in front after a while,
  // reconnect at once: the box replays what was missed from the cursor.
  let hiddenAt: number | null = null;
  const hide = () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      cursor.flush();
      return;
    }
    const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
    hiddenAt = null;
    if (away >= RESUME_RECONNECT_MS && s.status !== 'unauthorized' && s.status !== 'closed') s.reconnect();
  };
  const pagehide = () => cursor.flush();
  window.addEventListener('online', online);
  window.addEventListener('offline', offline);
  document.addEventListener('visibilitychange', hide);
  window.addEventListener('pagehide', pagehide);
  return () => {
    window.removeEventListener('online', online);
    window.removeEventListener('offline', offline);
    document.removeEventListener('visibilitychange', hide);
    window.removeEventListener('pagehide', pagehide);
    cursor.flush();
    s.stop();
    if (stream === s) stream = null;
  };
}

/**
 * Signed in again while the stream is up: the box ends the stream that belonged to the previous
 * session, and the client would only come back after its backoff (about 3 s without events).
 * Reconnect now, under the new session. Nothing to do when no stream is running.
 */
export function reconnectEvents(): void {
  if (stream && stream.status !== 'closed') stream.reconnect();
}

/** Sign-out: the saved cursor belongs to the old session. */
export function forgetEventCursor(): void {
  cursor.reset();
  clearCursor();
  stream?.stop();
  stream = null;
}
