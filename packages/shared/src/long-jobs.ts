import { z } from 'zod';
import { Id, NodeId, ThreadId, Timestamp } from './common.js';

// ---------------------------------------------------------------------------
// One-off long-context jobs (§1.4 L4: "131K per slot, 1M native for one-off long jobs").
//
// A long job gathers material (attachments' full text, a thread's raw history), asks the core
// model once and posts the answer into the thread that asked for it as a `context_item` node with
// `purpose: 'long_job'` (ContextItemNodeData). Material over one slot restarts the core engine
// with the model's native long context for the job. Owner: the agent (`/long-jobs` routes,
// `long_job` tool). The engine side is reported in `SystemStatus.long_context` too.
// ---------------------------------------------------------------------------

/** Statuses while the job holds (or is getting) the engines. */
export const LONG_JOB_ACTIVE = ['preparing', 'starting', 'running', 'restoring'] as const;
export const LongJobStatus = z.enum(['queued', 'waiting', ...LONG_JOB_ACTIVE, 'done', 'failed', 'cancelled']);
export type LongJobStatus = z.infer<typeof LongJobStatus>;

/** Statuses a job never leaves. */
export const LONG_JOB_TERMINAL: readonly LongJobStatus[] = ['done', 'failed', 'cancelled'];

/** 'slot': fit a normal 131K slot; 'long': core restarted with the long context. */
export const LongJobMode = z.enum(['slot', 'long']);
export type LongJobMode = z.infer<typeof LongJobMode>;

export const LongJobHistory = z.object({
  thread_id: ThreadId,
  from_node_id: NodeId.optional(),
  to_node_id: NodeId.optional(),
});
export type LongJobHistory = z.infer<typeof LongJobHistory>;

export const LongJobSources = z.object({
  attachment_ids: z.array(z.string().min(1)).max(50),
  history: LongJobHistory.nullable(),
});
export type LongJobSources = z.infer<typeof LongJobSources>;

export const LongJob = z.object({
  id: Id,
  thread_id: ThreadId,
  run_id: Id.nullable(),
  title: z.string(),
  instruction: z.string(),
  sources: LongJobSources,
  status: LongJobStatus,
  mode: LongJobMode.nullable(),
  input_tokens: z.number().int().nullable(),
  output_tokens: z.number().int().nullable(),
  /** The `context_item` node holding the answer (or the failure). */
  result_node_id: NodeId.nullable(),
  error: z.string().nullable(),
  /** When a `waiting` job is tried again. */
  retry_at: Timestamp.nullable(),
  created_at: Timestamp,
  started_at: Timestamp.nullable(),
  ended_at: Timestamp.nullable(),
});
export type LongJob = z.infer<typeof LongJob>;

/** `POST /long-jobs`: at least one attachment or a conversation history. */
export const LongJobCreate = z
  .object({
    thread_id: ThreadId,
    instruction: z.string().trim().min(1).max(8000),
    title: z.string().trim().min(1).max(120).optional(),
    attachment_ids: z.array(z.string().min(1)).max(50).default([]),
    history: LongJobHistory.optional(),
  })
  .refine((b) => b.attachment_ids.length > 0 || b.history !== undefined, {
    message: 'name at least one attachment or a conversation history to read',
  });
export type LongJobCreate = z.input<typeof LongJobCreate>;

/** What the long-context mode can do right now (`GET /long-jobs` `engine`, `SystemStatus.long_context`). */
export const LongContextState = z.object({
  /** Whether jobs larger than one slot can run (the core can restart with the long context). */
  available: z.boolean(),
  /** Why not, when not available. */
  reason: z.string().nullable(),
  /** Core runs in long-context mode right now. */
  active: z.boolean(),
  /** Prompt plus answer one job may use in long-context mode. */
  max_tokens: z.number().int(),
  /** Prompt plus answer that fits a normal slot (no restart). */
  slot_tokens: z.number().int(),
});
export type LongContextState = z.infer<typeof LongContextState>;

/** `GET /long-jobs?limit=&thread_id=` (newest first). */
export const LongJobsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  thread_id: z.coerce.number().int().optional(),
});
export type LongJobsQuery = z.input<typeof LongJobsQuery>;

export const LongJobList = z.object({ jobs: z.array(LongJob), engine: LongContextState });
export type LongJobList = z.infer<typeof LongJobList>;

export const LongJobResponse = z.object({ job: LongJob });
export type LongJobResponse = z.infer<typeof LongJobResponse>;

/** The job has not ended (queued, waiting for the engines, or running). */
export function longJobOpen(j: Pick<LongJob, 'status'>): boolean {
  return !LONG_JOB_TERMINAL.includes(j.status);
}
