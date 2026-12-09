import type {
  Clock,
  EnqueueOptions,
  Job,
  JobCtx,
  JobHandler,
  JobQueueControl,
  JobState,
  Logger,
  SqlDb,
} from '@opentruffle/shared';
import { createIdGenerator, systemClock } from './clock.js';
import { nullLogger } from './log.js';

/** Throw from a handler to fail the job immediately, without retries. */
export class NonRetryableError extends Error {
  override name = 'NonRetryableError';
}

/** Throw from a handler to retry after a specific delay (still counts as an attempt). */
export class RetryAfterError extends Error {
  override name = 'RetryAfterError';
  constructor(
    message: string,
    readonly delayMs: number,
  ) {
    super(message);
  }
}

export interface BackoffOptions {
  baseMs?: number;
  factor?: number;
  maxMs?: number;
  /** 0..1 fraction of random jitter (default 0 → deterministic). */
  jitter?: number;
}

/** Exponential backoff: base·factor^(attempt−1), capped. `attempt` is 1-based (the attempt that just failed). */
export function exponentialBackoff(o: BackoffOptions = {}): (attempt: number) => number {
  const base = o.baseMs ?? 1000;
  const factor = o.factor ?? 2;
  const max = o.maxMs ?? 10 * 60_000;
  const jitter = o.jitter ?? 0;
  return (attempt) => {
    const d = Math.min(max, base * factor ** Math.max(0, attempt - 1));
    return Math.round(jitter ? d * (1 - jitter + Math.random() * 2 * jitter) : d);
  };
}

export interface JobQueueOptions {
  db: SqlDb;
  clock?: Clock;
  log?: Logger;
  /** Lease length; a running job whose lease expires is considered crashed and re-leased (default 60 s). */
  leaseMs?: number;
  /** Poll interval while started (default 1 s). */
  pollMs?: number;
  backoff?: (attempt: number) => number;
  /** Global cap on concurrently running jobs (default 8). */
  concurrency?: number;
  defaultMaxAttempts?: number;
  newId?: () => string;
}

interface Registration {
  handler: JobHandler;
  concurrency: number;
  running: number;
}

interface Inflight {
  controller: AbortController;
  promise: Promise<void>;
  stopRenew: () => void;
}

interface JobRow {
  id: string;
  type: string;
  payload: string;
  priority: number;
  state: JobState;
  run_at: number;
  attempts: number;
  max_attempts: number;
  locked_until: number | null;
  dedupe_key: string | null;
  result: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

const parseJson = (s: string | null): unknown => {
  if (s === null) return null;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

const toJob = (r: JobRow): Job => ({ ...r, payload: parseJson(r.payload), result: parseJson(r.result) });

/**
 * Durable SQLite job queue (`jobs` table, §3.3).
 *
 * - **Lease:** leasing sets `state='running'`, increments `attempts` and sets `locked_until`.
 *   Leases are renewed automatically while the handler runs and are never shortened
 *   (`ctx.extendLease` can push them further out); an expired lease (crashed process) makes
 *   the job leasable again.
 * - **Fencing:** the leased `attempts` value is a fencing token. Every write for a lease
 *   (complete, fail, retry, renew) matches `attempts`, so a worker whose lease expired and was
 *   re-leased elsewhere cannot overwrite the new holder's outcome. A failed renewal (lease
 *   lost, or cancelled by another process) aborts the handler's `ctx.signal`.
 * - **Retry:** a throwing handler is retried with exponential backoff until `max_attempts`;
 *   `NonRetryableError` fails immediately, `RetryAfterError` sets the delay. A graceful stop()
 *   re-queues in-flight jobs without consuming an attempt.
 * - **Dedupe:** see EnqueueOptions.dedupeKey. The key stays on the job while it is queued or
 *   running; an enqueue with the same key while it runs takes the key (one follow-up job,
 *   debounce semantics). A retry keeps the key unless a follow-up took it. Terminal jobs
 *   release it.
 * - **Priority:** higher `priority` runs first, then earlier `run_at`.
 * - **Concurrency:** per type (register option, default 1) and global.
 * - **Cancel:** queued jobs become `cancelled`; running jobs are marked `cancelled` and their
 *   `ctx.signal` is aborted.
 */
export function createJobQueue(o: JobQueueOptions): JobQueueControl {
  const { db } = o;
  const clock = o.clock ?? systemClock;
  const log = o.log ?? nullLogger;
  const leaseMs = o.leaseMs ?? 60_000;
  const pollMs = o.pollMs ?? 1000;
  const backoff = o.backoff ?? exponentialBackoff();
  const globalConcurrency = o.concurrency ?? 8;
  const defaultMaxAttempts = o.defaultMaxAttempts ?? 3;
  const newId = o.newId ?? createIdGenerator(clock);

  const handlers = new Map<string, Registration>();
  const inflight = new Map<string, Inflight>();
  let started = false;
  let stopping = false;
  let cancelPoll: (() => void) | null = null;
  let pumpScheduled = false;
  /** Running jobs cancelled via cancel() (their state is already 'cancelled'). */
  const cancelled = new Set<string>();

  // Lease-scoped writes are fenced by `attempts` (the value this worker leased).
  const stmt = {
    findQueuedByKey: db.prepare<{ id: string }>("SELECT id FROM jobs WHERE dedupe_key = ? AND state = 'queued'"),
    releaseKey: db.prepare("UPDATE jobs SET dedupe_key = NULL WHERE dedupe_key = ? AND state <> 'queued'"),
    insert: db.prepare(
      `INSERT INTO jobs(id, type, payload, priority, state, run_at, attempts, max_attempts, dedupe_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, 0, ?, ?, ?, ?)`,
    ),
    get: db.prepare<JobRow>('SELECT * FROM jobs WHERE id = ?'),
    complete: db.prepare(
      `UPDATE jobs SET state = 'done', result = ?, error = NULL, locked_until = NULL, dedupe_key = NULL, updated_at = ?
       WHERE id = ? AND state = 'running' AND attempts = ?`,
    ),
    fail: db.prepare(
      `UPDATE jobs SET state = 'failed', error = ?, locked_until = NULL, dedupe_key = NULL, updated_at = ?
       WHERE id = ? AND state = 'running' AND attempts = ?`,
    ),
    /** Keeps dedupe_key if this job still holds it (a follow-up enqueue may have taken it). */
    retry: db.prepare(
      `UPDATE jobs SET state = 'queued', run_at = ?, error = ?, locked_until = NULL, updated_at = ?
       WHERE id = ? AND state = 'running' AND attempts = ?`,
    ),
    /** Graceful stop: re-queue and give back the attempt the lease consumed. */
    requeueStopped: db.prepare(
      `UPDATE jobs SET state = 'queued', attempts = MAX(attempts - 1, 0), run_at = ?, error = ?, locked_until = NULL, updated_at = ?
       WHERE id = ? AND state = 'running' AND attempts = ?`,
    ),
    /** Never shortens a lease. */
    renew: db.prepare(
      `UPDATE jobs SET locked_until = MAX(COALESCE(locked_until, 0), ?), updated_at = ?
       WHERE id = ? AND state = 'running' AND attempts = ?`,
    ),
    cancel: db.prepare(
      "UPDATE jobs SET state = 'cancelled', dedupe_key = NULL, locked_until = NULL, updated_at = ? WHERE id = ? AND state IN ('queued', 'running')",
    ),
  };

  const enqueue = (type: string, payload: unknown, eo: EnqueueOptions = {}): string => {
    const now = clock.now();
    const id = db
      .transaction((): string => {
        if (eo.dedupeKey) {
          const existing = stmt.findQueuedByKey.get(eo.dedupeKey);
          if (existing) return existing.id;
          // A running job (or a stale terminal row) may hold the key: the new job takes it over.
          stmt.releaseKey.run(eo.dedupeKey);
        }
        const jobId = newId();
        stmt.insert.run(
          jobId,
          type,
          JSON.stringify(payload ?? null),
          eo.priority ?? 50,
          eo.runAt ?? now,
          eo.maxAttempts ?? defaultMaxAttempts,
          eo.dedupeKey ?? null,
          now,
          now,
        );
        return jobId;
      })
      .immediate();
    schedulePump();
    return id;
  };

  /** Atomically lease the next ready job of `type`, excluding jobs already running here. */
  const leaseOne = (type: string): JobRow | undefined => {
    const now = clock.now();
    const exclude = [...inflight.keys()];
    const notIn = exclude.length ? `AND id NOT IN (${exclude.map(() => '?').join(',')})` : '';
    return db
      .prepare<JobRow>(
        `UPDATE jobs SET state = 'running', attempts = attempts + 1, locked_until = ?, updated_at = ?
         WHERE id = (
           SELECT id FROM jobs
           WHERE type = ? ${notIn}
             AND ((state = 'queued' AND run_at <= ?) OR (state = 'running' AND locked_until < ?))
           ORDER BY priority DESC, run_at ASC, created_at ASC, id ASC
           LIMIT 1)
         RETURNING *`,
      )
      .get(now + leaseMs, now, type, ...exclude, now, now);
  };

  const hasReady = (): boolean => {
    const types = [...handlers.keys()];
    if (!types.length) return false;
    const now = clock.now();
    const exclude = [...inflight.keys()];
    const notIn = exclude.length ? `AND id NOT IN (${exclude.map(() => '?').join(',')})` : '';
    const row = db
      .prepare(
        `SELECT 1 FROM jobs WHERE type IN (${types.map(() => '?').join(',')}) ${notIn}
         AND ((state = 'queued' AND run_at <= ?) OR (state = 'running' AND locked_until < ?)) LIMIT 1`,
      )
      .get(...types, ...exclude, now, now);
    return row !== undefined;
  };

  const run = (row: JobRow, reg: Registration): void => {
    const controller = new AbortController();
    const jobLog = log.child({ job_id: row.id, job_type: row.type, attempt: row.attempts });
    const fence = row.attempts;
    let leaseUntil = row.locked_until ?? clock.now() + leaseMs;
    let leaseLost = false;
    let cancelRenew: () => void = () => {};

    /** Push the lease to at least `until`; on a fenced miss the lease is gone, so abort the handler. */
    const renewTo = (until: number): void => {
      if (leaseLost) return;
      leaseUntil = Math.max(leaseUntil, until);
      if (stmt.renew.run(leaseUntil, clock.now(), row.id, fence).changes > 0) return;
      leaseLost = true;
      cancelRenew();
      if (!controller.signal.aborted) {
        jobLog.warn('job lease lost; aborting handler');
        controller.abort(new Error('lease lost'));
      }
    };
    const renewEvery = Math.max(1, Math.floor(leaseMs / 2));
    const scheduleRenew = () => {
      cancelRenew = clock.setTimeout(() => {
        // Nothing catches a throw from a timer: a write that fails here (disk full, database busy)
        // would take the whole process down. Keep the handler running and try again next time.
        try {
          renewTo(clock.now() + leaseMs);
        } catch (err) {
          jobLog.warn('job lease renewal failed', { err });
        }
        if (!leaseLost) scheduleRenew();
      }, renewEvery);
    };
    scheduleRenew();

    const ctx: JobCtx = {
      jobId: row.id,
      type: row.type,
      attempt: row.attempts,
      maxAttempts: row.max_attempts,
      signal: controller.signal,
      extendLease(ms = leaseMs) {
        renewTo(clock.now() + ms);
      },
      log: jobLog,
    };

    const discarded = (what: string) => jobLog.debug(`job ${what} discarded: lease lost or job cancelled`);

    reg.running++;
    const promise = (async () => {
      try {
        const result = await reg.handler(parseJson(row.payload), ctx);
        const json = result === undefined ? null : JSON.stringify(result);
        if (stmt.complete.run(json, clock.now(), row.id, fence).changes === 0) discarded('result');
      } catch (err) {
        const e = err as Error;
        const message = e?.message ?? String(err);
        const now = clock.now();
        if (controller.signal.aborted) {
          // Cancelled (state already 'cancelled'), lease lost (row belongs to another worker), or
          // stopping: only a graceful stop records anything, and it does not consume the attempt.
          if (stopping && !cancelled.has(row.id) && !leaseLost) {
            stmt.requeueStopped.run(now, `interrupted: ${message}`, now, row.id, fence);
          }
        } else if (err instanceof NonRetryableError || row.attempts >= row.max_attempts) {
          jobLog.warn('job failed', { err: message });
          if (stmt.fail.run(message, now, row.id, fence).changes === 0) discarded('failure');
        } else {
          const delay = err instanceof RetryAfterError ? err.delayMs : backoff(row.attempts);
          jobLog.info('job will retry', { err: message, delay_ms: delay });
          if (stmt.retry.run(now + delay, message, now, row.id, fence).changes === 0) discarded('retry');
        }
      } finally {
        cancelRenew();
        reg.running--;
        inflight.delete(row.id);
        cancelled.delete(row.id);
        schedulePump();
      }
    })();
    inflight.set(row.id, { controller, promise, stopRenew: () => cancelRenew() });
  };

  /** Fill free capacity with ready jobs. Returns the number of jobs started. */
  const pump = (): number => {
    if (stopping) return 0;
    let startedNow = 0;
    let progress = true;
    while (progress && inflight.size < globalConcurrency) {
      progress = false;
      for (const [type, reg] of handlers) {
        if (inflight.size >= globalConcurrency) break;
        if (reg.running >= reg.concurrency) continue;
        const row = leaseOne(type);
        if (!row) continue;
        if (row.attempts > row.max_attempts) {
          // Lease expired on the final attempt (crashed worker): give up.
          stmt.fail.run('lease expired after final attempt', clock.now(), row.id, row.attempts);
          progress = true;
          continue;
        }
        run(row, reg);
        startedNow++;
        progress = true;
      }
    }
    return startedNow;
  };

  function schedulePump(): void {
    if (!started || stopping || pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      if (!started || stopping) return;
      // Nothing catches a throw from a microtask either; the next poll leases what this one missed.
      try {
        pump();
      } catch (err) {
        log.error('job pump failed', { err });
      }
    });
  }

  const poll = (): void => {
    if (!started || stopping) return;
    try {
      pump();
    } catch (err) {
      log.error('job poll failed', { err });
    }
    cancelPoll = clock.setTimeout(poll, pollMs);
  };

  const queue: JobQueueControl = {
    enqueue,
    register(type, handler, ro = {}) {
      if (handlers.has(type)) throw new Error(`job handler already registered: ${type}`);
      handlers.set(type, { handler, concurrency: Math.max(1, ro.concurrency ?? 1), running: 0 });
      schedulePump();
    },
    cancel(id) {
      const changed = stmt.cancel.run(clock.now(), id).changes > 0;
      const f = inflight.get(id);
      if (f && changed) {
        cancelled.add(id);
        f.controller.abort(new Error('job cancelled'));
      }
    },
    start() {
      if (started) return;
      started = true;
      stopping = false;
      poll();
    },
    async stop() {
      stopping = true;
      started = false;
      cancelPoll?.();
      cancelPoll = null;
      for (const f of inflight.values()) f.controller.abort(new Error('job queue stopping'));
      await Promise.allSettled([...inflight.values()].map((f) => f.promise));
      stopping = false;
    },
    async drain() {
      for (;;) {
        pump();
        if (inflight.size === 0) {
          if (!hasReady()) return;
          continue;
        }
        await Promise.race([...inflight.values()].map((f) => f.promise));
      }
    },
    get(id) {
      const r = stmt.get.get(id);
      return r ? toJob(r) : undefined;
    },
    list(filter = {}) {
      const where: string[] = [];
      const args: unknown[] = [];
      if (filter.state) {
        where.push('state = ?');
        args.push(filter.state);
      }
      if (filter.type) {
        where.push('type = ?');
        args.push(filter.type);
      }
      const sql = `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, id ASC LIMIT ?`;
      return db
        .prepare<JobRow>(sql)
        .all(...args, filter.limit ?? 1000)
        .map(toJob);
    },
  };
  return queue;
}
