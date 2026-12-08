import type { Approval, ApprovalDecision, Node, SendMode, Thread } from '@opentruffle/shared';
import { type QueryClient, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { api } from './api';
import { flattenNodes, type NodesData, type NodesPage, sortThreads, upsertNode, upsertThread } from './convo-cache';
import { qk } from './query';
import { useRunStore, useStreamStore } from './stores';

/** Hooks over the Convo routes (§3.4 Convo). Shared with Home's card mini-threads. */

export const MAIN_THREAD_ID = 0;
export const NODES_PAGE_SIZE = 50;
/** The route's maximum `limit`; used while paging back to a jump target. */
export const NODES_PAGE_MAX = 200;

/** Size of the next older page per thread (`loadOlder({ deep })` raises it while jumping). */
const olderPageLimit = new Map<number, number>();

export function useThreads() {
  return useQuery({
    queryKey: qk.threads,
    queryFn: async ({ signal }) => {
      const { threads } = await api.call('GET /threads', { query: { include_hidden: true }, signal });
      for (const t of threads) if (t.running !== undefined) useRunStore.getState().seed(t.id, t.running);
      return threads;
    },
  });
}

export function useVisibleThreads(includeHidden: boolean): Thread[] {
  const { data } = useThreads();
  return useMemo(() => sortThreads((data ?? []).filter((t) => includeHidden || !t.hidden)), [data, includeHidden]);
}

export function useThread(threadId: number): Thread | undefined {
  const { data } = useThreads();
  return data?.find((t) => t.id === threadId);
}

export function useNodes(threadId: number) {
  const q = useInfiniteQuery({
    queryKey: qk.nodes(threadId),
    initialPageParam: null as number | null,
    queryFn: async ({ pageParam, signal }): Promise<NodesPage> => {
      const res = await api.call('GET /threads/:id/nodes', {
        params: { id: threadId },
        query: {
          limit: pageParam === null ? NODES_PAGE_SIZE : (olderPageLimit.get(threadId) ?? NODES_PAGE_SIZE),
          ...(pageParam !== null ? { before: pageParam } : {}),
        },
        signal,
      });
      // The fetched snapshot already contains whatever was streamed so far.
      for (const n of res.nodes) if (n.status === 'streaming') useStreamStore.getState().clear(n.id);
      return { nodes: [...res.nodes].sort((a, b) => a.id - b.id), has_more: res.has_more };
    },
    getNextPageParam: (last) => (last.has_more && last.nodes[0] ? last.nodes[0].id : undefined),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const nodes = useMemo(() => flattenNodes(q.data as NodesData | undefined), [q.data]);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = q;
  /** Fetch the next older page; `deep` uses the largest page the route allows (jumps). */
  const loadOlder = useCallback(
    (deep = false) => {
      if (!hasNextPage || isFetchingNextPage) return;
      olderPageLimit.set(threadId, deep ? NODES_PAGE_MAX : NODES_PAGE_SIZE);
      void fetchNextPage();
    },
    [threadId, hasNextPage, isFetchingNextPage, fetchNextPage],
  );
  return { ...q, nodes, loadOlder };
}

/** A single node, from any loaded thread cache or `GET /nodes/:id`. */
export function useNode(nodeId: number | null | undefined) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: qk.node(nodeId ?? -1),
    enabled: typeof nodeId === 'number' && nodeId > 0,
    queryFn: async ({ signal }) => (await api.call('GET /nodes/:id', { params: { id: nodeId! }, signal })).node,
    initialData: () => {
      if (!nodeId) return undefined;
      for (const [, data] of qc.getQueriesData<NodesData>({ queryKey: ['nodes'] })) {
        for (const p of data?.pages ?? []) {
          const n = p.nodes.find((x) => x.id === nodeId);
          if (n) return n;
        }
      }
      return undefined;
    },
    staleTime: 60_000,
  });
}

export interface SendInput {
  text: string;
  attachmentIds?: string[];
  replyTo?: number;
  mode?: SendMode;
  voice?: boolean;
}

export function useSendMessage(threadId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: SendInput) => {
      const res = await api.call('POST /threads/:id/messages', {
        params: { id: threadId },
        body: {
          text: input.text,
          attachment_ids: input.attachmentIds ?? [],
          mode: input.mode ?? 'send',
          ...(input.replyTo ? { reply_to: input.replyTo } : {}),
          ...(input.voice ? { voice: true } : {}),
        },
      });
      return res;
    },
    onSuccess: (res) => applySendResult(qc, threadId, res),
  });
}

/**
 * After `POST /threads/:id/messages`: record the run as queued (unless the stream already
 * reported it) and make sure the sent message shows even if the stream is reconnecting. The
 * node is only patched into a thread cache that is already loaded: creating one here would hold
 * just this message with `has_more: false` and, with `staleTime: Infinity`, hide the thread's
 * history when Convo opens (the Ask bar sends into Main from other screens).
 */
export async function applySendResult(
  qc: QueryClient,
  threadId: number,
  res: { node_id: number; run_id: string },
  fetchNode: (id: number) => Promise<Node> = async (id) => (await api.call('GET /nodes/:id', { params: { id } })).node,
): Promise<void> {
  useRunStore.getState().noteQueued(threadId, res.run_id);
  if (!qc.getQueryData(qk.nodes(threadId))) return;
  try {
    const node = await fetchNode(res.node_id);
    qc.setQueryData<NodesData>(qk.nodes(threadId), (d) => (d ? upsertNode(d, node) : d));
  } catch {
    // the SSE copy will arrive
  }
}

export function useInterrupt(threadId: number) {
  return useMutation({
    mutationFn: () => api.call('POST /threads/:id/interrupt', { params: { id: threadId } }),
  });
}

/**
 * `GET /approvals/:id` (cold load of an approval card or inline approval): the cache is otherwise
 * fed by `approval.created` / `approval.decided` events. A fetched pending approval never replaces
 * a decision already cached from a newer event.
 */
export async function fetchApproval(qc: QueryClient, id: string, signal?: AbortSignal): Promise<Approval> {
  const a = (await api.call('GET /approvals/:id', { params: { id }, ...(signal ? { signal } : {}) })).approval;
  const cur = qc.getQueryData<Approval>(qk.approval(id));
  return cur && cur.state !== 'pending' && a.state === 'pending' ? cur : a;
}

/** The approval with `id`: from the event-fed cache, else fetched once. */
export function useApproval(id: string) {
  const qc = useQueryClient();
  return useQuery<Approval>({
    queryKey: qk.approval(id),
    queryFn: ({ signal }) => fetchApproval(qc, id, signal),
    enabled: id !== '',
    // Events keep it current; a refetch would only race them.
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
}

export function useDecideApproval() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { id: string } & ApprovalDecision) =>
      (await api.call('POST /approvals/:id', { params: { id: v.id }, body: { decision: v.decision, note: v.note } }))
        .approval,
    onSuccess: (a: Approval) => qc.setQueryData(qk.approval(a.id), a),
  });
}

function useThreadMutation<V>(fn: (v: V) => Promise<{ thread: Thread }>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: ({ thread }) => qc.setQueryData<Thread[]>(qk.threads, (l) => upsertThread(l, thread)),
  });
}

export function useCreateSideThread() {
  return useThreadMutation((v: { parentNodeId?: number; title?: string }) =>
    api.call('POST /threads', {
      body: {
        kind: 'side',
        ...(v.parentNodeId ? { parent_node_id: v.parentNodeId } : {}),
        ...(v.title ? { title: v.title } : {}),
      },
    }),
  );
}

export function useRenameThread() {
  return useThreadMutation((v: { id: number; title: string }) =>
    api.call('PATCH /threads/:id', { params: { id: v.id }, body: { title: v.title } }),
  );
}

/**
 * `threadAction()` in the shared route table types every thread action's response as
 * `Ok | { thread }` and drops the `read` body type, so narrow here.
 */
function expectThread(res: unknown): { thread: Thread } {
  if (res && typeof res === 'object' && 'thread' in res) return res as { thread: Thread };
  throw new Error('The server did not return the updated conversation.');
}

export function useHideThread() {
  return useThreadMutation(async (v: { id: number; hidden: boolean }) =>
    expectThread(
      v.hidden
        ? await api.call('POST /threads/:id/hide', { params: { id: v.id } })
        : await api.call('POST /threads/:id/restore', { params: { id: v.id } }),
    ),
  );
}

export function useMarkRead() {
  return useThreadMutation(async (v: { id: number; nodeId?: number }) =>
    expectThread(
      await api.call('POST /threads/:id/read', {
        params: { id: v.id },
        ...({ body: v.nodeId ? { node_id: v.nodeId } : {} } as unknown as { body?: undefined }),
      }),
    ),
  );
}

/** Nodes as rendered: buffered stream text is appended to the stored content. */
export function liveContent(node: Node, buffered: string | undefined): string {
  return buffered ? node.content + buffered : node.content;
}
