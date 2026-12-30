import { z } from 'zod';
import { Card, CardRemoveReason } from './cards.js';
import { Id, NodeId, ThreadId, Timestamp, Urgency } from './common.js';
import { Approval, Node, RunStatus, RunTrigger, Thread } from './convo.js';
import { DreamPhase, DreamRunStatus } from './dream.js';
import { MapView } from './map.js';
import { ScheduleRunStatus } from './schedules.js';
import { ServerTask } from './server-tasks.js';
import { AmbientState, Meeting, SystemStatus, TranscriptSegment } from './system.js';

// ---------------------------------------------------------------------------
// Event types (§3.4 Events). SSE frames: `id: <seq>`, `event: <type>`, `data: <json payload>`.
// ---------------------------------------------------------------------------

export const EVENT_PAYLOADS = {
  'thread.updated': z.object({ thread: Thread }),
  'node.created': z.object({ node: Node }),
  /**
   * Streaming deltas; never persisted (see EPHEMERAL_EVENTS for their seq). `progress` carries
   * `ToolCtx.progress(msg)` for an action/tool_call node (C8 live status); its `delta` replaces
   * the previous progress text rather than appending to it.
   */
  'node.delta': z.object({
    node_id: NodeId,
    run_id: Id,
    channel: z.enum(['text', 'thinking', 'tool_args', 'progress']),
    delta: z.string(),
  }),
  'node.completed': z.object({ node: Node }),
  /**
   * A stored node changed after creation: action status (running → ok/error), late citations or
   * link previews, an approval node's state, `pending_user_response`. Carries the full node.
   */
  'node.updated': z.object({ node: Node }),
  'run.status': z.object({
    run_id: Id,
    thread_id: ThreadId,
    trigger: RunTrigger,
    status: RunStatus,
    error: z.string().nullable().optional(),
    slot: z.number().int().nullable().optional(),
  }),
  'approval.created': z.object({ approval: Approval }),
  'approval.decided': z.object({ approval: Approval }),
  'card.upserted': z.object({ card: Card }),
  'card.removed': z.object({ id: Id, reason: CardRemoveReason }),
  'schedule.fired': z.object({
    schedule_id: Id,
    name: z.string(),
    status: ScheduleRunStatus,
    run_id: Id.nullable().optional(),
    next_run_at: Timestamp.nullable().optional(),
  }),
  'memory.changed': z.object({
    entity: z.enum(['profile', 'memory', 'insight', 'entity', 'custom_instructions']),
    op: z.enum(['create', 'update', 'retire', 'delete']),
    id: Id.nullable().optional(),
    cause: z.string().optional(),
  }),
  'map.updated': z.object({ view: MapView, epoch: z.number().int(), full: z.boolean() }),
  'dream.progress': z.object({
    dream_id: Id,
    phase: DreamPhase,
    pct: z.number().min(0).max(100),
    line: z.string().optional(),
  }),
  'dream.finished': z.object({
    dream_id: Id,
    status: DreamRunStatus,
    adapter_id: Id.nullable().optional(),
    summary: z.string().nullable().optional(),
  }),
  'app.needs_auth': z.object({ app_id: z.string(), connection_id: Id, detail: z.string().optional() }),
  /** An app was installed, or a connection added (`connection_id`). Not emitted for a redeploy. */
  'app.installed': z.object({ app_id: z.string(), version: z.string(), connection_id: Id.nullable().optional() }),
  /** An installed app was redeployed in place (`POST /apps/update`): new code, same connections. */
  'app.updated': z.object({ app_id: z.string(), from_version: z.string(), version: z.string() }),
  /**
   * A connection that needed a new sign-in works again: a reconnect finished, or a call or
   * background cycle already in flight succeeded. Its sign-in prompts and cards stop waiting.
   */
  'app.reconnected': z.object({ app_id: z.string(), connection_id: Id }),
  /**
   * An install, add-connection or reconnect session ended without finishing (`error` or
   * `cancelled`, expiry included); a session that finishes emits `app.installed` (or
   * `app.reconnected`) instead.
   */
  'app.install_ended': z.object({
    session_id: Id,
    app_id: z.string(),
    connection_id: Id.nullable(),
    status: z.enum(['error', 'cancelled']),
    error: z.string().nullable(),
  }),
  notification: z.object({
    title: z.string(),
    body: z.string(),
    urgency: Urgency,
    link: z.string().optional(),
    tag: z.string().optional(),
  }),
  'system.status': z.object({ status: SystemStatus.partial() }),
  /** Ambient light state changes; never persisted (EPHEMERAL_EVENTS). */
  'ambient.state': z.object({ state: AmbientState, theme: z.string().optional(), until: Timestamp.optional() }),
  /**
   * A meeting was created, ended, or its summary/recording landed (`GET /meetings/:id` shape).
   * Persisted, so a reconnecting client sees the final state.
   */
  'meeting.updated': z.object({ meeting: Meeting }),
  /**
   * Live transcript of an open meeting (C7/A21): the segments decoded from the audio chunk
   * `seq`; `final` segments are also stored as transcript nodes on the meeting thread
   * (`node.created`), partial ones are replaced by later events. Never persisted.
   */
  'meeting.transcript': z.object({
    meeting_id: Id,
    thread_id: ThreadId.nullable(),
    seq: z.number().int().nonnegative(),
    segments: z.array(TranscriptSegment),
    final: z.boolean(),
  }),
  /**
   * Background server task progress, approval prompt, login prompt, or completion. State
   * transitions are persisted; high-frequency download byte ticks use `{ persist: false }`.
   */
  'server_task.updated': z.object({
    task: ServerTask,
  }),
} as const;

export type EventType = keyof typeof EVENT_PAYLOADS;
export const EVENT_TYPES = Object.keys(EVENT_PAYLOADS) as EventType[];
export const EventType = z.enum(EVENT_TYPES as [EventType, ...EventType[]]);

export type EventPayload<T extends EventType> = z.infer<(typeof EVENT_PAYLOADS)[T]>;
export type EventPayloadInput<T extends EventType> = z.input<(typeof EVENT_PAYLOADS)[T]>;

/**
 * Event types that are never written to the `events` table, whatever the producer passes.
 *
 * Seq semantics (the contract every producer, the bus, SSE and clients follow):
 *   1. A *persisted* event gets the next seq: persisted seqs are unique and strictly increasing,
 *      and `replay(since)` / `Last-Event-ID` returns exactly the persisted events with seq > since.
 *   2. An *ephemeral* event (a type in EPHEMERAL_EVENTS, or any type emitted with
 *      `{persist:false}`, see OPTIONALLY_EPHEMERAL_EVENTS) is never stored and never replayed. It
 *      carries the seq of the latest persisted event at the time it was emitted, so its seq is not
 *      unique: it may repeat, and may equal the seq of a persisted event delivered just before or
 *      (when a listener emits re-entrantly) just after it.
 *   3. In process, `BusEvent.ephemeral` is `true` on ephemeral events (absent otherwise).
 *   4. On the SSE wire every frame carries `id: <seq>`, so `Last-Event-ID` is always the latest
 *      persisted seq the client has seen and resuming from it never skips a persisted event.
 *   5. Clients keep `cursor = max(seq seen)`, deliver every live frame whose seq >= cursor and drop
 *      only frames with seq < cursor (stale duplicates of a replay); a seq equal to the cursor is
 *      never a duplicate on its own. The server never sends a live event twice and dedupes the
 *      replay/live overlap by seq for persisted events only.
 */
export const EPHEMERAL_EVENTS: ReadonlySet<EventType> = new Set<EventType>([
  'node.delta',
  'ambient.state',
  'meeting.transcript',
]);

/**
 * Persisted types that some producers emit with `{persist:false}` for high-frequency updates (the
 * final state is always persisted): Dream progress lines, scheduler bookkeeping (`schedule.fired`
 * for skipped/coalesced firings) and map rebuild previews. Informational: the bus honours
 * `persist:false` for any type.
 */
export const OPTIONALLY_EPHEMERAL_EVENTS: ReadonlySet<EventType> = new Set<EventType>([
  'dream.progress',
  'schedule.fired',
  'map.updated',
  'server_task.updated',
]);

/** Whether an emit of `type` with `opts` is persisted (rule 1 vs 2 above). */
export function isPersistedEmit(type: EventType, opts?: { persist?: boolean }): boolean {
  return !EPHEMERAL_EVENTS.has(type) && opts?.persist !== false;
}

/** A bus event as delivered to listeners and SSE clients. */
export type BusEvent<T extends EventType = EventType> = {
  [K in T]: {
    seq: number;
    ts: number;
    type: K;
    payload: EventPayload<K>;
    /** True on events that were not persisted (see EPHEMERAL_EVENTS); absent on persisted ones. */
    ephemeral?: true;
  };
}[T];

/** Parse an unknown event envelope (e.g. on the SSE client). */
export function parseEvent(raw: { seq: number; ts: number; type: string; payload: unknown }): BusEvent {
  const schema = EVENT_PAYLOADS[raw.type as EventType];
  if (!schema) throw new Error(`unknown event type: ${raw.type}`);
  return { seq: raw.seq, ts: raw.ts, type: raw.type, payload: schema.parse(raw.payload) } as BusEvent;
}

/** SSE `GET /events` query (in addition to the `Last-Event-ID` header). */
export const EventsQuery = z.object({
  since: z.coerce.number().int().optional(),
  types: z
    .string()
    .optional()
    .transform((s) => (s ? (s.split(',') as EventType[]) : undefined)),
});
export type EventsQuery = z.input<typeof EventsQuery>;
