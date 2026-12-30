import { z } from 'zod';
import { Id, ThreadId, Timestamp } from './common.js';

/** Only the server can attach provenance to incoming messages. */
export const SenderOrigin = z.object({
  kind: z.enum(['owner_session', 'owner_admin_key', 'api_key', 'mcp', 'shortcuts', 'internal']),
  actor_id: z.string().min(1).max(200),
});
export type SenderOrigin = z.infer<typeof SenderOrigin>;

export function isOwnerOrigin(origin: SenderOrigin | undefined): boolean {
  return origin?.kind === 'owner_session' || origin?.kind === 'owner_admin_key';
}

export const ServerTaskMode = z.enum(['off', 'ask', 'auto']);
export const ServerTaskStatus = z.enum([
  'awaiting_approval',
  'queued',
  'running',
  'awaiting_input',
  'done',
  'failed',
  'cancelled',
]);
export type ServerTaskStatus = z.infer<typeof ServerTaskStatus>;
export function serverTaskOpen(task: { status: ServerTaskStatus }): boolean {
  return !['done', 'failed', 'cancelled'].includes(task.status);
}

export const ServerTaskGoal = z.string().trim().min(1).max(16000);
export const ServerTaskCreate = z.object({ goal: ServerTaskGoal, thread_id: ThreadId.default(0) }).strict();
export const ServerTasksQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(30),
  thread_id: z.coerce.number().int().optional(),
  status: ServerTaskStatus.optional(),
});

export const ServerTask = z.object({
  id: Id,
  thread_id: ThreadId,
  goal: z.string(),
  status: ServerTaskStatus,
  message: z.string(),
  created_at: Timestamp,
  updated_at: Timestamp,
});
export type ServerTask = z.infer<typeof ServerTask>;
export const ServerTaskStep = z.object({
  id: Id,
  tool: z.string(),
  label: z.string(),
  output: z.string(),
  failed: z.boolean(),
  change: z
    .object({
      action: z.enum(['created', 'modified', 'deleted']),
      path: z.string(),
      diff: z.string(),
      undone: z.boolean(),
    })
    .nullable(),
});
export type ServerTaskStep = z.infer<typeof ServerTaskStep>;
export const ServerTaskResponse = z.object({ task: ServerTask });
export const ServerTaskDetailResponse = ServerTaskResponse.extend({ steps: z.array(ServerTaskStep) });
export type ServerTaskDetailResponse = z.infer<typeof ServerTaskDetailResponse>;
