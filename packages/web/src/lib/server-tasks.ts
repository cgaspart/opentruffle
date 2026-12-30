import type {
  ServerTaskApproveBody,
  ServerTaskDetailResponse,
  ServerTaskRejectBody,
  ServerTasksPolicyPatch,
  ServerTasksPolicyResponse,
  ServerTaskUndoBody,
} from '@opentruffle/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { qk } from './query';

export function useServerTaskDetail(taskId: string | undefined) {
  return useQuery<ServerTaskDetailResponse>({
    queryKey: qk.serverTask(taskId ?? ''),
    enabled: Boolean(taskId),
    queryFn: ({ signal }) => api.call('GET /server-tasks/:id', { params: { id: taskId! }, signal }),
    staleTime: 10_000,
  });
}

export function useServerTasksList() {
  return useQuery({
    queryKey: qk.serverTasks,
    queryFn: ({ signal }) => api.call('GET /server-tasks', { query: { limit: 50 }, signal }).then((r) => r.tasks),
    staleTime: 15_000,
  });
}

export function useApproveServerTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string } & ServerTaskApproveBody) =>
      api.call('POST /server-tasks/:id/approve', {
        params: { id: v.id },
        body: {
          ...(v.enable_server_tasks !== undefined ? { enable_server_tasks: v.enable_server_tasks } : {}),
          ...(v.selected_options !== undefined ? { selected_options: v.selected_options } : {}),
          ...(v.remember !== undefined ? { remember: v.remember } : {}),
          ...(v.plan_revision !== undefined ? { plan_revision: v.plan_revision } : {}),
        },
      }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: qk.serverTask(res.task.id) });
      if (res.task.parent_task_id) void qc.invalidateQueries({ queryKey: qk.serverTask(res.task.parent_task_id) });
      void qc.invalidateQueries({ queryKey: qk.serverTasks });
      void qc.invalidateQueries({ queryKey: qk.serverTasksPolicy });
      void qc.invalidateQueries({ queryKey: qk.settings });
    },
  });
}

export function useRejectServerTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string } & ServerTaskRejectBody) =>
      api.call('POST /server-tasks/:id/reject', {
        params: { id: v.id },
        body: { ...(v.note ? { note: v.note } : {}) },
      }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: qk.serverTask(res.task.id) });
      if (res.task.parent_task_id) void qc.invalidateQueries({ queryKey: qk.serverTask(res.task.parent_task_id) });
      void qc.invalidateQueries({ queryKey: qk.serverTasks });
    },
  });
}

export function useCancelServerTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.call('POST /server-tasks/:id/cancel', { params: { id } }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: qk.serverTask(res.task.id) });
      if (res.task.parent_task_id) void qc.invalidateQueries({ queryKey: qk.serverTask(res.task.parent_task_id) });
      void qc.invalidateQueries({ queryKey: qk.serverTasks });
    },
  });
}

export function useUndoServerTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string } & ServerTaskUndoBody) =>
      api.call('POST /server-tasks/:id/undo', {
        params: { id: v.id },
        body: { ...(v.change_id ? { change_id: v.change_id } : {}) },
      }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: qk.serverTask(res.task.id) });
      void qc.invalidateQueries({ queryKey: qk.serverTasks });
    },
  });
}

export function useServerTasksPolicy() {
  return useQuery<ServerTasksPolicyResponse>({
    queryKey: qk.serverTasksPolicy,
    queryFn: ({ signal }) => api.call('GET /server-tasks/policy', { signal }),
    staleTime: 15_000,
  });
}

export function useUpdateServerTasksPolicy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: ServerTasksPolicyPatch) => api.call('PUT /server-tasks/policy', { body: patch }),
    onSuccess: (res) => {
      qc.setQueryData(qk.serverTasksPolicy, res);
      void qc.invalidateQueries({ queryKey: qk.settings });
      void qc.invalidateQueries({ queryKey: qk.serverTasks });
    },
  });
}

export function useRevokeServerTaskRule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.call('DELETE /server-tasks/rules/:id', { params: { id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.serverTasksPolicy });
    },
  });
}

export function useStopAllServerTasks() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.call('POST /server-tasks/stop-all'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.serverTasks });
      void qc.invalidateQueries({ queryKey: ['server-task'] });
    },
  });
}
