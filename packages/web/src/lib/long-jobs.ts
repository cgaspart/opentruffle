import { z } from 'zod';
import { ApiRequestError, api, errorFrom, notifyUnauthorized } from './api';

/**
 * One-off long-context jobs (§1.4 L4): `GET /long-jobs`, `POST /long-jobs/:id/cancel`.
 *
 * The shared route table has no long-job routes yet, so this module carries its own copy of the
 * agent's contract (packages/agent/src/long-jobs.ts) and talks to the routes directly.
 */

export const LONG_JOB_ACTIVE = ['preparing', 'starting', 'running', 'restoring'] as const;
export const LongJobStatus = z.enum(['queued', 'waiting', ...LONG_JOB_ACTIVE, 'done', 'failed', 'cancelled']);
export type LongJobStatus = z.infer<typeof LongJobStatus>;

export const LongJob = z.object({
  id: z.string(),
  thread_id: z.number().int(),
  title: z.string(),
  instruction: z.string(),
  status: LongJobStatus,
  mode: z.enum(['slot', 'long']).nullable(),
  input_tokens: z.number().int().nullable(),
  output_tokens: z.number().int().nullable(),
  result_node_id: z.number().int().nullable(),
  error: z.string().nullable(),
  retry_at: z.number().int().nullable(),
  created_at: z.number().int(),
  started_at: z.number().int().nullable(),
  ended_at: z.number().int().nullable(),
});
export type LongJob = z.infer<typeof LongJob>;

export const LongJobEngine = z.object({
  available: z.boolean(),
  reason: z.string().nullable(),
  active: z.boolean(),
  max_tokens: z.number().int(),
  slot_tokens: z.number().int(),
});
export type LongJobEngine = z.infer<typeof LongJobEngine>;

export const LongJobList = z.object({ jobs: z.array(LongJob), engine: LongJobEngine });
export type LongJobList = z.infer<typeof LongJobList>;

/** The job has not ended (queued, waiting for the engines, or running). */
export function longJobOpen(j: Pick<LongJob, 'status'>): boolean {
  return j.status !== 'done' && j.status !== 'failed' && j.status !== 'cancelled';
}

const STATUS_TEXT: Record<LongJobStatus, string> = {
  queued: 'Queued',
  waiting: 'Waiting for the engines',
  preparing: 'Reading the material',
  starting: 'Restarting the model with a long context',
  running: 'Running',
  restoring: 'Restoring the model',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export function longJobStatusText(j: Pick<LongJob, 'status'>): string {
  return STATUS_TEXT[j.status];
}

/** "312K tokens", "8.4K tokens", "950 tokens". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M tokens`;
  if (n >= 10_000) return `${Math.round(n / 1000)}K tokens`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K tokens`;
  return `${n} tokens`;
}

/** One line under a job: size, how it ran, and why it failed or waits. */
export function longJobDetail(j: LongJob): string {
  const parts: string[] = [];
  if (j.input_tokens !== null) parts.push(formatTokens(j.input_tokens));
  if (j.mode === 'long') parts.push('long-context mode');
  else if (j.mode === 'slot') parts.push('normal context');
  if ((j.status === 'failed' || j.status === 'waiting') && j.error) parts.push(j.error);
  return parts.join(' · ');
}

/** The heading of a long job's result in its conversation (a `long_job` context node's data). */
export function longJobHeading(data: unknown): string {
  const d = (data ?? {}) as { title?: unknown; status?: unknown };
  const title = typeof d.title === 'string' && d.title ? ` · ${d.title}` : '';
  return `${d.status === 'failed' ? 'Long job failed' : 'Long job'}${title}`;
}

/** What the long-context mode can do on this box right now. */
export function longJobEngineText(e: LongJobEngine): string {
  if (e.active) return 'The core model is running a long job now; conversations pause for about a minute around it.';
  if (!e.available) {
    return `Only material up to ${formatTokens(e.slot_tokens)} can be read in one pass${e.reason ? ` (${e.reason})` : ''}.`;
  }
  return `Up to ${formatTokens(e.max_tokens)} in one pass. Material over ${formatTokens(e.slot_tokens)} restarts the core model with a long context for the job (about a minute each way).`;
}

async function request<T>(schema: z.ZodType<T>, key: string, path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(api.url(path), {
      credentials: 'same-origin',
      ...init,
      headers: { accept: 'application/json', ...(init.headers ?? {}) },
    });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    throw new ApiRequestError(0, 'network', 'Could not reach your box. Check the connection and try again.');
  }
  if (res.status === 401) notifyUnauthorized(key);
  if (!res.ok) throw await errorFrom(res);
  const parsed = schema.safeParse(await res.json());
  if (!parsed.success) throw new ApiRequestError(res.status, 'contract', `Unexpected response from ${key}`);
  return parsed.data;
}

export const longJobsApi = {
  list(o: { limit?: number; signal?: AbortSignal } = {}): Promise<LongJobList> {
    return request(LongJobList, 'GET /long-jobs', `/long-jobs?limit=${o.limit ?? 10}`, {
      ...(o.signal ? { signal: o.signal } : {}),
    });
  },
  cancel(id: string): Promise<LongJob> {
    return request(
      z.object({ job: LongJob }),
      'POST /long-jobs/:id/cancel',
      `/long-jobs/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
      },
    ).then((r) => r.job);
  },
};
