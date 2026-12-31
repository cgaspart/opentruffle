import type { ServerTaskDetailResponse } from '@opentruffle/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { qk } from './query';
import { errorMessage, toast } from './toast';

type Action =
  | { type: 'approve' | 'cancel' }
  | { type: 'answer'; answer: string; question_id: string }
  | { type: 'undo'; step_id: string };

export function useRecentServerTasks(enabled: boolean) {
  return useQuery({
    queryKey: qk.serverTasks,
    enabled,
    queryFn: ({ signal }) => api.call('GET /server-tasks', { query: { limit: 20 }, signal }).then((r) => r.tasks),
  });
}

export function useServerTask(id: string) {
  const qc = useQueryClient();
  const params = { id };
  const query = useQuery<ServerTaskDetailResponse>({
    queryKey: qk.serverTask(id),
    enabled: !!id,
    queryFn: ({ signal }) => api.call('GET /server-tasks/:id', { params, signal }),
  });
  const action = useMutation({
    mutationFn: async (a: Action) => {
      switch (a.type) {
        case 'approve':
          return api.call('POST /server-tasks/:id/approve', { params });
        case 'cancel':
          return api.call('POST /server-tasks/:id/cancel', { params });
        case 'answer':
          return api.call('POST /server-tasks/:id/answer', {
            params,
            body: { answer: a.answer, question_id: a.question_id },
          });
        case 'undo':
          return api.call('POST /server-tasks/:id/undo', { params, body: { step_id: a.step_id } });
      }
    },
    onError: (e) => toast.error('Could not update task', { body: errorMessage(e) }),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.serverTask(id) }),
  });
  return { query, action };
}

export function useStopAllServerTasks() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.call('POST /server-tasks/stop-all'),
    onSuccess: ({ stopped }) => {
      void qc.invalidateQueries({ queryKey: ['server-task'] });
      void qc.invalidateQueries({ queryKey: qk.serverTasks });
      toast.success(stopped ? `Stopped ${stopped} server task${stopped === 1 ? '' : 's'}` : 'No server tasks running');
    },
    onError: (e) => toast.error('Could not stop tasks', { body: errorMessage(e) }),
  });
}
