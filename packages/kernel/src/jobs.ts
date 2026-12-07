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
 *   Leases are renewed automatically while the handler runs; an expired lease (crashed
 *   process) makes the job leasable again.
 * - **Retry:** a throwing handler is retried with exponential backoff until `max_attempts`;
 *   `NonRetryableError` fails immediately, `RetryAfterError` sets the delay.
 * - **Dedupe:** `dedupeKey` is held while the job is queued; enqueue with the same key returns
 *   the queued job's id. The key is released when the job is leased, so new work arriving
 *   while it runs schedules exactly one follow-up (debounce semantics).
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

  const stmt = {
    findQueuedByKey: db.prepare<{ id: string }>("SELECT id FROM jobs WHERE dedupe_key = ? AND state = 'queued'"),
    releaseKey: db.prepare("UPDATE jobs SET dedupe_key = NULL WHERE dedupe_key = ? AND state <> 'queued'"),
    insert: db.prepare(
      `INSERT INTO jobs(id, type, payload, priority, state, run_at, attempts, max_attempts, dedupe_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, 0, ?, ?, ?, ?)`,
    ),
    get: db.prepare<JobRow>('SELECT * FROM jobs WHERE id = ?'),
    complete: db.prepare(
      "UPDATE jobs SET state = 'done', result = ?, error = NULL, locked_until = NULL, updated_at = ? WHERE id = ? AND state = 'running'",
    ),
    fail: db.prepare(
      "UPDATE jobs SET state = 'failed', error = ?, locked_until = NULL, updated_at = ? WHERE id = ? AND state = 'running'",
    ),
    retry: db.prepare(
      "UPDATE jobs SET state = 'queued', run_at = ?, error = ?, locked_until = NULL, updated_at = ? WHERE id = ? AND state = 'running'",
    ),
    renew: db.prepare("UPDATE jobs SET locked_until = ?, updated_at = ? WHERE id = ? AND state = 'running'"),
    cancel: db.prepare(
      "UPDATE jobs SET state = 'cancelled', dedupe_key = NULL, locked_until = NULL, updated_at = ? WHERE id = ? AND state IN ('queued', 'running')",
    ),
  };

  const enqueue = (type: string, payload: unknown, eo: EnqueueOptions = {}): string => {
    const now = clock.now();
    const id = db.transaction((): string => {
      if (eo.dedupeKey) {
        const existing = stmt.findQueuedByKey.get(eo.dedupeKey);
        if (existing) return existing.id;
        // A terminal/running row cannot still hold the key (released on lease), but be defensive.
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
    })();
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
        `UPDATE jobs SET state = 'running', attempts = attempts + 1, locked_until = ?, dedupe_key = NULL, updated_at = ?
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
    let cancelRenew: () => void = () => {};
    const renewEvery = Math.max(1, Math.floor(leaseMs / 2));
    const scheduleRenew = () => {
      cancelRenew = clock.setTimeout(() => {
        const now = clock.now();
        stmt.renew.run(now + leaseMs, now, row.id);
        scheduleRenew();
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
        const now = clock.now();
        stmt.renew.run(now + ms, now, row.id);
      },
      log: jobLog,
    };

    reg.running++;
    const promise = (async () => {
      try {
        const result = await reg.handler(parseJson(row.payload), ctx);
        stmt.complete.run(result === undefined ? null : JSON.stringify(result), clock.now(), row.id);
      } catch (err) {
        const e = err as Error;
        const message = e?.message ?? String(err);
        const now = clock.now();
        if (controller.signal.aborted) {
          // Cancelled (state already 'cancelled') or stopping: nothing to record beyond the row state.
          if (stopping && !cancelled.has(row.id)) stmt.retry.run(now, `interrupted: ${message}`, now, row.id);
        } else if (err instanceof NonRetryableError || row.attempts >= row.max_attempts) {
          jobLog.warn('job failed', { err: message });
          stmt.fail.run(message, now, row.id);
        } else {
          const delay = err instanceof RetryAfterError ? err.delayMs : backoff(row.attempts);
          jobLog.info('job will retry', { err: message, delay_ms: delay });
          stmt.retry.run(now + delay, message, now, row.id);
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
          stmt.fail.run('lease expired after final attempt', clock.now(), row.id);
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
      if (started && !stopping) pump();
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
