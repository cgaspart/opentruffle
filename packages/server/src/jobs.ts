import { NonRetryableError } from '@opentruffle/kernel';
import { JOB_TYPES, type JobQueueControl } from '@opentruffle/shared';
import type { Updates } from './updates.js';

/**
 * The job queue every package receives, recording which types got a handler. The kernel queue
 * cannot list its handlers; the composition root checks the list against JOB_TYPES at startup so
 * a job type nothing handles is a boot-time error, not a job that sits queued forever.
 */
export function trackedJobs(jobs: JobQueueControl): { jobs: JobQueueControl; registered(): string[] } {
  const types = new Set<string>();
  const wrapped: JobQueueControl = {
    start: () => jobs.start(),
    stop: () => jobs.stop(),
    drain: () => jobs.drain(),
    get: (id) => jobs.get(id),
    list: (f) => jobs.list(f),
    enqueue: (type, payload, o) => jobs.enqueue(type, payload, o),
    cancel: (id) => jobs.cancel(id),
    register(type, handler, o) {
      jobs.register(type, handler, o);
      types.add(type);
    },
  };
  return { jobs: wrapped, registered: () => [...types].sort() };
}

/** Well-known job types with no handler (empty when every JOB_TYPES entry is covered). */
export function missingJobHandlers(registered: readonly string[]): string[] {
  const have = new Set(registered);
  return Object.values(JOB_TYPES).filter((t) => !have.has(t));
}

/** Core's own jobs: the nightly backup and the daily update check (§6.4). */
export function registerSystemJobs(o: {
  jobs: JobQueueControl;
  backup: () => Promise<unknown>;
  updates: Updates;
  airgap: () => boolean;
}) {
  o.jobs.register(JOB_TYPES.backup, async () => o.backup(), { concurrency: 1 });
  o.jobs.register(
    JOB_TYPES.updateCheck,
    async () => {
      if (o.airgap()) return { skipped: 'air-gap' };
      if (!o.updates.enabled()) return { skipped: 'update checks are off' };
      try {
        return await o.updates.check();
      } catch (err) {
        // GitHub unreachable or rate limited: the next daily run tries again.
        throw new NonRetryableError((err as Error).message);
      }
    },
    { concurrency: 1 },
  );
}
