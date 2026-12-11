import type { Node } from '@opentruffle/shared';
import type { QueryClient } from '@tanstack/react-query';
import { findNode, type NodesData, upsertNode } from './convo-cache';

/**
 * A thread's messages are fetched while the event stream is live, and the response replaces the
 * cached thread with what the box held when it read it. Whatever the stream delivered since then
 * would be undone for good: a finished reply back to half-written, a new one gone. So nodes that
 * arrive during a fetch are kept aside and put back once it is done.
 */
const arrived = new WeakMap<QueryClient, Map<number, Map<number, Node>>>();

const nodesKey = (threadId: number) => ['nodes', threadId] as const;

/** A node came over the stream: remember it if its thread is being fetched. */
export function noteLiveNode(qc: QueryClient, node: Node): void {
  const status = qc.getQueryState(nodesKey(node.thread_id))?.fetchStatus;
  if (status === undefined || status === 'idle') return;
  const threads = arrived.get(qc) ?? new Map<number, Map<number, Node>>();
  const nodes = threads.get(node.thread_id) ?? new Map<number, Node>();
  arrived.set(qc, threads.set(node.thread_id, nodes.set(node.id, node)));
}

/** Put back what arrived while `threadId` was being fetched. */
function restore(qc: QueryClient, threadId: number): void {
  const nodes = arrived.get(qc)?.get(threadId);
  if (!nodes) return;
  arrived.get(qc)?.delete(threadId);
  qc.setQueryData<NodesData>(nodesKey(threadId), (d) => {
    if (!d) return d;
    let next = d;
    for (const node of nodes.values()) {
      // A reply still being written is at least as complete in the response, and more is to come.
      if (node.status === 'streaming' && findNode(next, node.id)) continue;
      next = upsertNode(next, node);
    }
    return next;
  });
}

/** Keep the thread caches of `qc` from losing events to a fetch. Called once per client. */
export function protectLiveNodes(qc: QueryClient): void {
  qc.getQueryCache().subscribe((e) => {
    const [kind, threadId] = e.query.queryKey;
    if (kind !== 'nodes' || typeof threadId !== 'number') return;
    if (e.type === 'removed') arrived.get(qc)?.delete(threadId);
    if (e.type !== 'updated') return;
    // Left over from a fetch that failed: this one will read newer copies.
    if (e.action.type === 'fetch') arrived.get(qc)?.delete(threadId);
    // `manual` is a setQueryData, not a response.
    if (e.action.type === 'success' && !e.action.manual) restore(qc, threadId);
  });
}
