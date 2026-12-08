import type { ContextItemNodeData, LongContextState, LongJob, LongJobStatus } from '@opentruffle/shared';

/**
 * How one-off long-context jobs (§1.4 L4) read in the PWA. The jobs themselves come from the
 * typed client (`GET /long-jobs`, `POST /long-jobs/:id/cancel`; shared long-jobs.ts); this module
 * only words them.
 */

export { LONG_JOB_ACTIVE, longJobOpen } from '@opentruffle/shared';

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
export function longJobDetail(j: Pick<LongJob, 'input_tokens' | 'mode' | 'status' | 'error'>): string {
  const parts: string[] = [];
  if (j.input_tokens !== null) parts.push(formatTokens(j.input_tokens));
  if (j.mode === 'long') parts.push('long-context mode');
  else if (j.mode === 'slot') parts.push('normal context');
  if ((j.status === 'failed' || j.status === 'waiting') && j.error) parts.push(j.error);
  return parts.join(' · ');
}

/** The heading of a long job's result in its conversation (a `long_job` context node's data). */
export function longJobHeading(data: Pick<ContextItemNodeData, 'title' | 'status'> | null | undefined): string {
  const title = data?.title ? ` · ${data.title}` : '';
  return `${data?.status === 'failed' ? 'Long job failed' : 'Long job'}${title}`;
}

/** What the long-context mode can do on this box right now. */
export function longJobEngineText(e: LongContextState): string {
  if (e.active) return 'The core model is running a long job now; conversations pause for about a minute around it.';
  if (!e.available) {
    return `Only material up to ${formatTokens(e.slot_tokens)} can be read in one pass${e.reason ? ` (${e.reason})` : ''}.`;
  }
  return `Up to ${formatTokens(e.max_tokens)} in one pass. Material over ${formatTokens(e.slot_tokens)} restarts the core model with a long context for the job (about a minute each way).`;
}
