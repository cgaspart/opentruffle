import { QueryClient } from '@tanstack/react-query';
import { isApiError } from './api';
import { protectLiveNodes } from './live-nodes';

/** Query keys shared by every view (they patch the same caches). */
export const qk = {
  authStatus: ['auth', 'status'] as const,
  settings: ['settings'] as const,
  threads: ['threads'] as const,
  nodes: (threadId: number) => ['nodes', threadId] as const,
  node: (nodeId: number) => ['node', nodeId] as const,
  approval: (id: string) => ['approval', id] as const,
  search: (q: string, thread: number | null) => ['search', q, thread] as const,
  remote: ['system', 'remote'] as const,
  toolIcons: ['tools', 'icons'] as const,
  dreamAll: ['dream'] as const,
  dreamOverview: ['dream', 'overview'] as const,
  dreamDetail: (id: string) => ['dream', 'detail', id] as const,
  dreamPending: ['dream', 'pending'] as const,
  dreamSettings: ['dream', 'settings'] as const,
  serverTasks: ['server-tasks'] as const,
  serverTask: (id: string) => ['server-task', id] as const,
  serverTasksPolicy: ['server-tasks', 'policy'] as const,
};

export function createQueryClient(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        // SSE keeps caches fresh; refetching on focus would only duplicate that.
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        retry: (count, err) => {
          if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
          return count < 2;
        },
      },
      mutations: { retry: false },
    },
  });
  // Approvals arrive over SSE without a dedicated GET route; keep them cached until logout.
  qc.setQueryDefaults(['approval'], { gcTime: Number.POSITIVE_INFINITY });
  protectLiveNodes(qc);
  return qc;
}

export const queryClient: QueryClient = createQueryClient();
