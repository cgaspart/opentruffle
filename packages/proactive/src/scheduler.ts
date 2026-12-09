import {
  type AppCycleJobPayload,
  GateResult,
  JOB_TYPES,
  type ReminderDraft,
  type RunOutcome,
  type Schedule,
  ScheduleAction,
  ScheduleCreate,
  type ScheduleOwner,
  type ScheduleRunStatus,
  type Scheduler,
  ScheduleSpec,
  type ScheduleUpdate,
  THREAD_IDS,
} from '@opentruffle/shared';
import { z } from 'zod';
import { type ProactiveContext, stateDelete, stateGet, stateSet, threadInfo, userTimeZone } from './context.js';
import { notifyReminder, reminderKey, reminderMeta, reminderSchedule, saveReminderMeta } from './reminders.js';
import { allowedAt, fitAllowed, nextTick, ticksBetween, validateCron } from './schedule-time.js';
import { isAllowedReadOnlyTool } from './tool-index.js';
import { durationMs, errorMessage, MINUTE, parseJson, truncate } from './util.js';

/**
 * Scheduler (§4.8): one clock timer per enabled schedule, rebuilt from SQLite at boot.
 *
 * - **Coalescing:** ticks missed while the box slept (or was off) collapse into a single run as
 *   soon as possible within the schedule's allowed days/window; the run is recorded with the
 *   number of ticks it stands for and a `coalesced` event is emitted.
 * - **No overlap:** a tick that fires while the previous run of the same schedule is still going
 *   is skipped (status `coalesced`); "run now" during a run is refused.
 * - **Windows and days:** `daily_window`, `allowed_days` and `forbidden_days` are evaluated in the
 *   user's timezone; a tick outside them is moved to the next allowed instant.
 * - **Gates:** an optional `gate_tool` runs first through AgentApi.callTool (trigger 'schedule');
 *   `{wake:false}` skips the action, so the LLM is not invoked. Its `context` is passed to prompt
 *   actions.
 * - **always:** a supervised process; the action is dispatched at start and re-dispatched by a
 *   watchdog (apps' runCycle keeps the process alive and is idempotent).
 *
 * Actions: `prompt` starts a run (trigger 'schedule') in its thread, or in a per-schedule
 * automation thread, and the schedule counts as running until the agent run ends; `tool` calls
 * AgentApi.callTool; `app_cycle` enqueues JOB_TYPES.appCycle (dedupe `apps.cycle:<connection>`);
 * `job` enqueues the named job (dedupe `schedule:<id>`).
 */

/** Longest single timer; long waits re-arm so wall-clock jumps (sleep, tz changes) are caught. */
export const MAX_TIMER_MS = 60 * MINUTE;
/** Watchdog period for `always` schedules (or their restart_backoff when longer). */
export const ALWAYS_WATCHDOG_MS = 5 * MINUTE;
/** How long a prompt run may take before the schedule stops counting it as running. */
export const RUN_WAIT_MS = 30 * MINUTE;
/** Interval schedules may not fire more often than this. */
export const MIN_INTERVAL_MS = 30_000;
/** Stagger between overdue schedules armed at boot/wake to prevent catch-up storms (MD-4). */
export const OVERDUE_STAGGER_MS = 2_000;
const MAX_OVERDUE_STAGGER_MS = 60_000;

export class ScheduleNotFoundError extends Error {
  override name = 'ScheduleNotFoundError';
}
export class ScheduleBusyError extends Error {
  override name = 'ScheduleBusyError';
}
export class ScheduleValidationError extends Error {
  override name = 'ScheduleValidationError';
}
export class ScheduleManagedError extends Error {
  override name = 'ScheduleManagedError';
}

interface ScheduleRow {
  id: string;
  owner: ScheduleOwner;
  app_id: string | null;
  name: string;
  kind: string;
  spec: string;
  action: string;
  gate_tool: string | null;
  enabled: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: ScheduleRunStatus | null;
  created_at: number;
}

export interface ScheduleRunRecord {
  id: string;
  schedule_id: string;
  trigger: 'timer' | 'manual';
  status: ScheduleRunStatus;
  coalesced: number;
  run_id: string | null;
  job_id: string | null;
  error: string | null;
  started_at: number;
  ended_at: number | null;
}

export interface ProactiveScheduler extends Scheduler {
  get(id: string): Schedule | undefined;
  /** Throws ScheduleNotFoundError. */
  require(id: string): Schedule;
  list(o?: { owner?: ScheduleOwner }): Schedule[];
  update(id: string, patch: ScheduleUpdate): Schedule;
  /** remove() for user-facing callers: refuses system- and app-owned schedules. */
  removeUser(id: string): void;
  runs(id: string, limit?: number): ScheduleRunRecord[];
  /** Ids of schedules whose run is in progress. */
  running(): string[];
  started(): boolean;
  /** Recompute every enabled schedule's next run (e.g. after a timezone change). */
  rearmAll(): void;
  /** Resolves when no schedule run is in progress. */
  whenIdle(): Promise<void>;
}

const COLS =
  'id, owner, app_id, name, kind, spec, action, gate_tool, enabled, next_run_at, last_run_at, last_status, created_at';

function rowToSchedule(r: ScheduleRow): Schedule | undefined {
  const spec = ScheduleSpec.safeParse(parseJson(r.spec, null));
  const action = ScheduleAction.safeParse(parseJson(r.action, null));
  if (!spec.success || !action.success) return undefined;
  return {
    id: r.id,
    owner: r.owner,
    app_id: r.app_id,
    name: r.name,
    kind: spec.data.kind,
    spec: spec.data,
    action: action.data,
    gate_tool: r.gate_tool,
    enabled: r.enabled === 1,
    next_run_at: r.next_run_at,
    last_run_at: r.last_run_at,
    last_status: r.last_status,
    created_at: r.created_at,
  };
}

interface Dispatched {
  status: ScheduleRunStatus;
  runId: string | null;
  jobId: string | null;
  error?: string;
  /** For prompt runs: settles with the final status once the agent run ends. */
  done?: Promise<{ status: ScheduleRunStatus; error?: string }>;
}

const automationThreadKey = (id: string) => `schedule_thread:${id}`;

/**
 * Validate a spec beyond its zod shape (cron syntax, interval floor, at least one future tick).
 * Pass `at` (the current instant and user timezone) to check that a recurring spec fires again.
 */
export function checkSpec(spec: ScheduleSpec, at?: { now: number; tz: string }): void {
  if (spec.kind === 'interval') {
    let ms: number;
    try {
      ms = durationMs(spec.every);
    } catch (err) {
      throw new ScheduleValidationError(errorMessage(err));
    }
    if (ms < MIN_INTERVAL_MS) {
      throw new ScheduleValidationError(`interval must be at least ${MIN_INTERVAL_MS / 1000}s`);
    }
  }
  if (spec.kind === 'always' && spec.restart_backoff) {
    try {
      durationMs(spec.restart_backoff);
    } catch (err) {
      throw new ScheduleValidationError(errorMessage(err));
    }
  }
  if (spec.kind === 'cron') {
    try {
      validateCron(spec.expr);
    } catch (err) {
      throw new ScheduleValidationError(`invalid cron expression: ${errorMessage(err)}`);
    }
  }
  if (spec.kind === 'interval' || spec.kind === 'times' || spec.kind === 'cron') {
    const allowed = spec.allowed_days ?? ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    if (allowed.every((d) => spec.forbidden_days?.includes(d))) {
      throw new ScheduleValidationError('the schedule has no allowed day');
    }
    if (at && nextTick(spec, at.now, at.tz) === null) {
      throw new ScheduleValidationError('the schedule never fires');
    }
  }
}

export function createScheduler(ctx: ProactiveContext): ProactiveScheduler {
  const { db, bus, clock, log, agent, jobs } = ctx;
  const timers = new Map<string, () => void>();
  const inFlight = new Map<string, Promise<void>>();
  /** Ticks found missed when a schedule was re-armed (boot, wake); folded into its next run. */
  const backlog = new Map<string, number>();
  let isStarted = false;

  const tz = () => userTimeZone(ctx);

  const get = (id: string): Schedule | undefined => {
    const r = db.prepare<ScheduleRow>(`SELECT ${COLS} FROM schedules WHERE id = ?`).get(id);
    return r ? rowToSchedule(r) : undefined;
  };

  const require = (id: string): Schedule => {
    const s = get(id);
    if (!s) throw new ScheduleNotFoundError(`schedule ${id} not found`);
    return s;
  };

  const list = (o: { owner?: ScheduleOwner } = {}): Schedule[] => {
    const rows = o.owner
      ? db.prepare<ScheduleRow>(`SELECT ${COLS} FROM schedules WHERE owner = ? ORDER BY created_at, id`).all(o.owner)
      : db.prepare<ScheduleRow>(`SELECT ${COLS} FROM schedules ORDER BY created_at, id`).all();
    const out: Schedule[] = [];
    for (const r of rows) {
      const s = rowToSchedule(r);
      if (s) out.push(s);
      else log.warn('schedule row is invalid; ignored', { schedule: r.id });
    }
    return out;
  };

  const watchdogMs = (s: Schedule) =>
    s.spec.kind === 'always' && s.spec.restart_backoff
      ? Math.max(ALWAYS_WATCHDOG_MS, durationMs(s.spec.restart_backoff))
      : ALWAYS_WATCHDOG_MS;

  /**
   * When the schedule should fire next, given `now`. Ticks are anchored on the last run (or the
   * creation time); a tick already in the past means runs were missed, which coalesce into one
   * run at the earliest allowed instant from now.
   */
  const computeNext = (s: Schedule, now: number, anchor?: number): number | null => {
    if (!s.enabled) return null;
    const zone = tz();
    const base = anchor ?? s.last_run_at ?? s.created_at;
    switch (s.spec.kind) {
      case 'always':
        return s.last_run_at === null ? now : Math.max(now, s.last_run_at + watchdogMs(s));
      case 'once':
        // A one-shot whose time passed while the box was off still fires once (as soon as armed).
        return s.last_run_at === null || s.last_run_at < s.spec.at ? s.spec.at : null;
      default: {
        const raw = nextTick(s.spec, base, zone);
        if (raw === null) return null;
        if (raw > now) return raw;
        return fitAllowed(s.spec, now, zone);
      }
    }
  };

  const writeNext = (id: string, next: number | null) =>
    db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(next, id);

  /** An enabled recurring schedule must always have a next run; say so loudly when it does not. */
  const warnIfStuck = (s: Schedule, next: number | null) => {
    if (next !== null || !s.enabled) return;
    if (s.spec.kind === 'interval' || s.spec.kind === 'times' || s.spec.kind === 'cron') {
      log.warn('enabled recurring schedule has no next run; it will not fire', { schedule: s.id, spec: s.spec });
    }
  };

  const disarm = (id: string) => {
    timers.get(id)?.();
    timers.delete(id);
  };

  const arm = (s: Schedule, minDelay = 0) => {
    disarm(s.id);
    if (!isStarted || !s.enabled || s.next_run_at === null) return;
    const delay = Math.max(minDelay, s.next_run_at - clock.now());
    const cancel = clock.setTimeout(
      () => {
        timers.delete(s.id);
        onTimer(s.id);
      },
      Math.min(delay, MAX_TIMER_MS),
    );
    timers.set(s.id, cancel);
  };

  /** Recompute and persist next_run_at, then (re)arm. */
  const reschedule = (id: string, anchor?: number, minDelay = 0): Schedule | undefined => {
    const s = get(id);
    if (!s) {
      disarm(id);
      return undefined;
    }
    const now = clock.now();
    const next = computeNext(s, now, anchor);
    backlog.delete(id);
    warnIfStuck(s, next);
    if (
      anchor === undefined &&
      next !== null &&
      (s.spec.kind === 'interval' || s.spec.kind === 'times' || s.spec.kind === 'cron')
    ) {
      // Ticks that fell due while nothing was armed: the catch-up run stands for one of them.
      const base = s.last_run_at ?? s.created_at;
      const due = ticksBetween(s.spec, base, now, tz());
      if (due > 1) backlog.set(id, due - 1);
    }
    writeNext(id, next);
    const updated = { ...s, next_run_at: next };
    arm(updated, minDelay);
    return updated;
  };

  const emitFired = (
    s: Schedule,
    status: ScheduleRunStatus,
    o: { runId?: string | null; next?: number | null; persist?: boolean } = {},
  ) => {
    bus.emit(
      'schedule.fired',
      {
        schedule_id: s.id,
        name: s.name,
        status,
        run_id: o.runId ?? null,
        next_run_at: o.next === undefined ? s.next_run_at : o.next,
      },
      o.persist === false ? { persist: false } : undefined,
    );
  };

  const insertRun = (
    s: Schedule,
    trigger: 'timer' | 'manual',
    coalesced: number,
    status: ScheduleRunStatus,
    ended = false,
  ) => {
    const id = ctx.newId();
    const now = clock.now();
    db.prepare(
      'INSERT INTO schedule_runs(id, schedule_id, trigger, status, coalesced, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, s.id, trigger, status, coalesced, now, ended ? now : null);
    return id;
  };

  const finishRun = (
    runRecord: string,
    scheduleId: string,
    r: { status: ScheduleRunStatus; runId?: string | null; jobId?: string | null; error?: string },
  ) => {
    db.prepare(
      'UPDATE schedule_runs SET status = ?, run_id = COALESCE(?, run_id), job_id = COALESCE(?, job_id), error = ?, ended_at = ? WHERE id = ?',
    ).run(r.status, r.runId ?? null, r.jobId ?? null, r.error ?? null, clock.now(), runRecord);
    db.prepare('UPDATE schedules SET last_status = ? WHERE id = ?').run(r.status, scheduleId);
  };

  // -------------------------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------------------------

  const automationThread = (s: Schedule): number => {
    const saved = stateGet<number>(ctx, automationThreadKey(s.id));
    if (saved !== undefined && threadInfo(ctx, saved)) return saved;
    const t = agent.createThread({ kind: 'automation', title: truncate(s.name, 200) });
    stateSet(ctx, automationThreadKey(s.id), t.id);
    return t.id;
  };

  const runGate = async (
    s: Schedule,
    runRecord: string,
  ): Promise<{ wake: true; context?: string } | { wake: false } | { error: string }> => {
    if (!s.gate_tool) return { wake: true };
    if (!isAllowedReadOnlyTool(db, s.gate_tool)) {
      return { error: `gate ${s.gate_tool} is not a known read-only tool; gates must be read-only` };
    }
    let res: Awaited<ReturnType<typeof agent.callTool>>;
    try {
      res = await agent.callTool(
        s.gate_tool,
        {},
        { runId: `schedule:${s.id}:${runRecord}:gate`, threadId: THREAD_IDS.system, trigger: 'schedule' },
      );
    } catch (err) {
      return { error: `gate ${s.gate_tool} failed: ${errorMessage(err)}` };
    }
    if ('approval' in res) return { error: `gate ${s.gate_tool} needs approval; gates must be read-only` };
    if (res.isError) return { error: `gate ${s.gate_tool} failed: ${truncate(res.content, 300)}` };
    let parsed = GateResult.safeParse(res.data);
    if (!parsed.success) {
      try {
        parsed = GateResult.safeParse(JSON.parse(res.content));
      } catch {
        // not JSON
      }
    }
    if (!parsed.success) return { error: `gate ${s.gate_tool} did not return {wake: boolean}` };
    if (!parsed.data.wake) return { wake: false };
    return parsed.data.context ? { wake: true, context: parsed.data.context } : { wake: true };
  };

  const runStatus = (o: RunOutcome): { status: ScheduleRunStatus; error?: string } =>
    o.run.status === 'ok' || o.run.status === 'interaction_required'
      ? { status: 'ok' }
      : { status: 'error', error: o.run.error ?? `run ended ${o.run.status}` };

  const dispatch = async (s: Schedule, runRecord: string, gateContext?: string): Promise<Dispatched> => {
    const a = s.action;
    switch (a.type) {
      case 'prompt': {
        const threadId = a.thread_id ?? automationThread(s);
        if (!threadInfo(ctx, threadId)) return { status: 'error', runId: null, jobId: null, error: 'thread not found' };
        const content = gateContext ? `${a.prompt}\n\nContext from the schedule's gate:\n${gateContext}` : a.prompt;
        const runId = await agent.startRun(threadId, 'schedule', [
          {
            role: 'context',
            kind: 'context_item',
            content,
            data: { purpose: 'schedule', schedule_id: s.id, schedule_name: s.name },
            occurred_at: clock.now(),
          },
        ]);
        const meta = reminderMeta(ctx, s.id);
        if (meta) void notifyReminder(ctx, s, meta);
        const done = agent
          .waitRun(runId, { timeoutMs: RUN_WAIT_MS })
          .then(runStatus)
          .catch((err: unknown) => ({ status: 'error' as const, error: `run did not finish: ${errorMessage(err)}` }));
        return { status: 'running', runId, jobId: null, done };
      }
      case 'tool': {
        const res = await agent.callTool(a.tool, a.args, {
          runId: `schedule:${s.id}:${runRecord}`,
          threadId: THREAD_IDS.system,
          trigger: 'schedule',
        });
        if ('approval' in res) return { status: 'ok', runId: null, jobId: null };
        return res.isError
          ? { status: 'error', runId: null, jobId: null, error: truncate(res.content, 500) }
          : { status: 'ok', runId: null, jobId: null };
      }
      case 'app_cycle': {
        const payload: AppCycleJobPayload = {
          ...(a.connection_id ? { connection_id: a.connection_id } : {}),
          ...(s.app_id ? { app_id: s.app_id } : {}),
          schedule_id: s.id,
        };
        if (!payload.connection_id && !payload.app_id) {
          return { status: 'error', runId: null, jobId: null, error: 'app_cycle needs a connection or an app' };
        }
        const jobId = jobs.enqueue(JOB_TYPES.appCycle, payload, {
          dedupeKey: `${JOB_TYPES.appCycle}:${payload.connection_id ?? payload.app_id}`,
        });
        return { status: 'ok', runId: null, jobId };
      }
      case 'job': {
        const jobId = jobs.enqueue(a.job, a.payload ?? {}, { dedupeKey: `schedule:${s.id}` });
        return { status: 'ok', runId: null, jobId };
      }
    }
  };

  /**
   * Fire a schedule: record the run, gate (timer runs only), dispatch. Resolves once the action
   * was dispatched; `track` settles when the run is over.
   */
  const execute = async (
    s: Schedule,
    trigger: 'timer' | 'manual',
    coalesced: number,
  ): Promise<{ dispatched: Dispatched; track: Promise<void> }> => {
    const quiet = s.spec.kind === 'always';
    const runRecord = insertRun(s, trigger, coalesced, 'running');
    let resolveTrack!: () => void;
    const track = new Promise<void>((r) => {
      resolveTrack = r;
    });
    inFlight.set(s.id, track);
    const end = (r: { status: ScheduleRunStatus; runId?: string | null; jobId?: string | null; error?: string }) => {
      try {
        finishRun(runRecord, s.id, r);
        if (r.error) log.warn('schedule run failed', { schedule: s.id, name: s.name, err: r.error });
        const cur = get(s.id) ?? s;
        emitFired(cur, r.status, { runId: r.runId ?? null, persist: !quiet });
      } finally {
        inFlight.delete(s.id);
        resolveTrack();
      }
    };
    try {
      if (!quiet) emitFired(s, 'running');
      let gateContext: string | undefined;
      if (trigger === 'timer') {
        const g = await runGate(s, runRecord);
        if ('error' in g) {
          const dispatched: Dispatched = { status: 'error', runId: null, jobId: null, error: g.error };
          end(dispatched);
          return { dispatched, track };
        }
        if (!g.wake) {
          const dispatched: Dispatched = { status: 'skipped_gate', runId: null, jobId: null };
          end(dispatched);
          return { dispatched, track };
        }
        gateContext = g.context;
      }
      const dispatched = await dispatch(s, runRecord, gateContext);
      if (dispatched.done) {
        db.prepare('UPDATE schedule_runs SET run_id = ? WHERE id = ?').run(dispatched.runId, runRecord);
        void dispatched.done.then((r) => end({ ...r, runId: dispatched.runId }));
      } else {
        end(dispatched);
      }
      return { dispatched, track };
    } catch (err) {
      const dispatched: Dispatched = { status: 'error', runId: null, jobId: null, error: errorMessage(err) };
      end(dispatched);
      return { dispatched, track };
    }
  };

  const onTimer = (id: string): void => {
    const s = get(id);
    if (!s?.enabled || s.next_run_at === null) return;
    const now = clock.now();
    if (s.next_run_at > now) {
      arm(s); // a capped timer: keep waiting
      return;
    }
    const zone = tz();
    // Missed ticks between the due tick and now collapse into this one run.
    const missed =
      s.spec.kind === 'always' || s.spec.kind === 'once'
        ? 0
        : ticksBetween(s.spec, s.next_run_at, now, zone) + (backlog.get(id) ?? 0);
    backlog.delete(id);
    db.prepare('UPDATE schedules SET last_run_at = ? WHERE id = ?').run(now, id);
    const fired: Schedule = { ...s, last_run_at: now };
    const next = computeNext(fired, now, now);
    warnIfStuck(fired, next);
    writeNext(id, next);
    arm({ ...fired, next_run_at: next });
    if (inFlight.has(id)) {
      // Never overlap: this tick folds into the run in progress.
      insertRun(fired, 'timer', 1, 'coalesced', true);
      emitFired({ ...fired, next_run_at: next }, 'coalesced', { persist: s.spec.kind !== 'always' });
      return;
    }
    if (s.spec.kind !== 'always' && s.spec.kind !== 'once' && !allowedAt(s.spec, now, zone)) {
      insertRun(fired, 'timer', missed, 'skipped_window', true);
      db.prepare("UPDATE schedules SET last_status = 'skipped_window' WHERE id = ?").run(id);
      emitFired({ ...fired, next_run_at: next }, 'skipped_window');
      return;
    }
    if (missed > 0) {
      log.info('missed schedule ticks coalesced into one run', { schedule: id, missed });
      emitFired({ ...fired, next_run_at: next }, 'coalesced');
    }
    void execute({ ...fired, next_run_at: next }, 'timer', missed).catch((err: unknown) =>
      log.error('schedule execution crashed', { schedule: id, err: errorMessage(err) }),
    );
  };

  /** Runs interrupted by a restart did not finish: mark them failed. */
  const recover = () => {
    const now = clock.now();
    db.prepare(
      "UPDATE schedule_runs SET status = 'error', error = 'interrupted by restart', ended_at = ? WHERE status = 'running'",
    ).run(now);
    db.prepare("UPDATE schedules SET last_status = 'error' WHERE last_status = 'running'").run();
  };

  const checkOwnerPolicy = (owner: ScheduleOwner, c: z.infer<typeof ScheduleCreate>): void => {
    if (owner === 'user') {
      if (c.action.type !== 'prompt' && c.action.type !== 'tool') {
        throw new ScheduleValidationError(
          `user schedules only support prompt and tool actions (got "${c.action.type}")`,
        );
      }
      if (c.spec.kind === 'always') {
        throw new ScheduleValidationError('user schedules cannot use spec kind "always"');
      }
    }
  };

  const parseCreate = (input: unknown, owner: ScheduleOwner): z.infer<typeof ScheduleCreate> => {
    const r = ScheduleCreate.safeParse(input);
    if (!r.success) throw new ScheduleValidationError(`invalid schedule: ${z.prettifyError(r.error)}`);
    checkSpec(r.data.spec, { now: clock.now(), tz: tz() });
    checkOwnerPolicy(owner, r.data);
    return r.data;
  };

  const api: ProactiveScheduler = {
    start() {
      if (isStarted) return;
      isStarted = true;
      recover();
      api.rearmAll();
    },

    stop() {
      isStarted = false;
      for (const id of [...timers.keys()]) disarm(id);
    },

    started: () => isStarted,

    rearmAll() {
      const now = clock.now();
      let overdue = 0;
      for (const s of list()) {
        if (!s.enabled) {
          disarm(s.id);
          if (s.next_run_at !== null) writeNext(s.id, null);
          continue;
        }
        const next = computeNext(s, now);
        const stagger =
          next !== null && next <= now ? Math.min(overdue++ * OVERDUE_STAGGER_MS, MAX_OVERDUE_STAGGER_MS) : 0;
        reschedule(s.id, undefined, stagger);
      }
    },

    create(input) {
      const { owner = 'user', app_id = null, ...rest } = input;
      const c = parseCreate(rest, owner);
      if (owner === 'app' && !app_id) throw new ScheduleValidationError('app schedules need an app_id');
      const now = clock.now();
      const id = ctx.newId();
      db.prepare(
        `INSERT INTO schedules(id, owner, app_id, name, kind, spec, action, gate_tool, enabled, next_run_at,
           last_run_at, last_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
      ).run(
        id,
        owner,
        app_id,
        c.name,
        c.spec.kind,
        JSON.stringify(c.spec),
        JSON.stringify(c.action),
        c.gate_tool ?? null,
        c.enabled ? 1 : 0,
        now,
      );
      return reschedule(id) ?? require(id);
    },

    update(id, patch) {
      const cur = require(id);
      const merged = {
        name: patch.name ?? cur.name,
        spec: patch.spec ?? cur.spec,
        action: patch.action ?? cur.action,
        gate_tool: patch.gate_tool === undefined ? cur.gate_tool : patch.gate_tool,
        enabled: patch.enabled ?? cur.enabled,
      };
      const c = parseCreate(merged, cur.owner);
      db.prepare(
        'UPDATE schedules SET name = ?, kind = ?, spec = ?, action = ?, gate_tool = ?, enabled = ? WHERE id = ?',
      ).run(
        c.name,
        c.spec.kind,
        JSON.stringify(c.spec),
        JSON.stringify(c.action),
        c.gate_tool ?? null,
        c.enabled ? 1 : 0,
        id,
      );
      const timingChanged =
        patch.spec !== undefined && JSON.stringify(patch.spec) !== JSON.stringify(cur.spec)
          ? true
          : patch.enabled !== undefined && patch.enabled !== cur.enabled;
      // A new cadence starts counting from now rather than catching up on the old one.
      return reschedule(id, timingChanged && c.spec.kind !== 'once' ? clock.now() : undefined) ?? require(id);
    },

    remove(id) {
      require(id);
      disarm(id);
      backlog.delete(id);
      db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
      stateDelete(ctx, automationThreadKey(id));
      stateDelete(ctx, reminderKey(id));
    },

    removeUser(id) {
      const s = require(id);
      if (s.owner !== 'user') {
        throw new ScheduleManagedError(
          `${s.owner === 'system' ? 'system automations' : 'app schedules'} cannot be deleted; disable it instead`,
        );
      }
      api.remove(id);
    },

    async runNow(id) {
      const s = require(id);
      if (inFlight.has(id)) throw new ScheduleBusyError(`schedule ${s.name} is already running`);
      const now = clock.now();
      db.prepare('UPDATE schedules SET last_run_at = ? WHERE id = ?').run(now, id);
      const { dispatched } = await execute({ ...s, last_run_at: now }, 'manual', 0);
      if (dispatched.status === 'error' && dispatched.runId === null && dispatched.jobId === null) {
        log.warn('manual schedule run failed', { schedule: id, err: dispatched.error });
      }
      return { runId: dispatched.runId, jobId: dispatched.jobId };
    },

    reminder(r: ReminderDraft) {
      const { create, meta } = reminderSchedule(ctx, r);
      const s = api.create({ ...create, owner: 'user' });
      saveReminderMeta(ctx, s.id, meta);
      return s;
    },

    get,
    require,
    list,

    runs(id, limit = 20) {
      return db
        .prepare<ScheduleRunRecord>(
          `SELECT id, schedule_id, trigger, status, coalesced, run_id, job_id, error, started_at, ended_at
           FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
        )
        .all(id, limit);
    },

    running: () => [...inFlight.keys()],

    async whenIdle() {
      while (inFlight.size > 0) await Promise.all([...inFlight.values()]);
    },
  };
  return api;
}
