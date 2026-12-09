import { z } from 'zod';
import { Duration, Id, JsonObject, ThreadId, TimeOfDay, Timestamp, Weekday } from './common.js';

// ---------------------------------------------------------------------------
// Schedules (§1.5 A3/A19, §3.3 schedules, §4.8 scheduler)
// ---------------------------------------------------------------------------

export const ScheduleOwner = z.enum(['user', 'app', 'system']);
export type ScheduleOwner = z.infer<typeof ScheduleOwner>;

export const ScheduleKind = z.enum(['interval', 'always', 'times', 'once', 'cron']);
export type ScheduleKind = z.infer<typeof ScheduleKind>;

const DayFilters = {
  /** Only run on these days (default: every day). */
  allowed_days: z.array(Weekday).optional(),
  /** Never run on these days. */
  forbidden_days: z.array(Weekday).optional(),
};

/** `schedules.spec` — the same shapes app manifests use (A3). `kind` mirrors the column. */
export const ScheduleSpec = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('interval'),
    every: Duration,
    /** Only fire between these local times (inclusive start, exclusive end). */
    daily_window: z.tuple([TimeOfDay, TimeOfDay]).optional(),
    ...DayFilters,
  }),
  /** Keep a long-running app process supervised. */
  z.object({ kind: z.literal('always'), restart_backoff: Duration.optional() }),
  z.object({ kind: z.literal('times'), run_times: z.array(TimeOfDay).min(1), ...DayFilters }),
  z.object({ kind: z.literal('once'), at: Timestamp }),
  z.object({ kind: z.literal('cron'), expr: z.string(), ...DayFilters }),
]);
export type ScheduleSpec = z.infer<typeof ScheduleSpec>;

/** `schedules.action`. */
export const ScheduleAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('prompt'), prompt: z.string(), thread_id: ThreadId.optional() }),
  z.object({ type: z.literal('app_cycle'), connection_id: Id.optional() }),
  z.object({ type: z.literal('tool'), tool: z.string(), args: JsonObject.default({}) }),
  z.object({ type: z.literal('job'), job: z.string(), payload: z.unknown().optional() }),
]);
export type ScheduleAction = z.infer<typeof ScheduleAction>;

export const ScheduleRunStatus = z.enum(['ok', 'error', 'skipped_gate', 'skipped_window', 'coalesced', 'running']);
export type ScheduleRunStatus = z.infer<typeof ScheduleRunStatus>;

export const Schedule = z.object({
  id: Id,
  owner: ScheduleOwner,
  app_id: z.string().nullable(),
  name: z.string(),
  kind: ScheduleKind,
  spec: ScheduleSpec,
  action: ScheduleAction,
  /** Script gate tool run first; `{wake:false}` skips the LLM (§4.8). */
  gate_tool: z.string().nullable(),
  enabled: z.boolean(),
  next_run_at: Timestamp.nullable(),
  last_run_at: Timestamp.nullable(),
  last_status: ScheduleRunStatus.nullable(),
  created_at: Timestamp,
});
export type Schedule = z.infer<typeof Schedule>;

export const ScheduleCreate = z.object({
  name: z.string().min(1),
  spec: ScheduleSpec,
  action: ScheduleAction,
  gate_tool: z.string().nullable().optional(),
  enabled: z.boolean().default(true),
});
export type ScheduleCreate = z.input<typeof ScheduleCreate>;

export const ScheduleUpdate = z.object({
  name: z.string().min(1).optional(),
  spec: ScheduleSpec.optional(),
  action: ScheduleAction.optional(),
  gate_tool: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
});
export type ScheduleUpdate = z.infer<typeof ScheduleUpdate>;

/** What a gate tool must return (§4.8). */
export const GateResult = z.looseObject({ wake: z.boolean(), context: z.string().optional() });
export type GateResult = z.infer<typeof GateResult>;

/** reminder_create (§1.4 L9): sugar for a `once` schedule with a prompt action. */
export const ReminderDraft = z.object({
  text: z.string().min(1),
  at: Timestamp,
  thread_id: ThreadId.optional(),
  notify: z.boolean().default(true),
});
export type ReminderDraft = z.input<typeof ReminderDraft>;
