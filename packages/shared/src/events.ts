import { z } from 'zod';
import { Card, CardRemoveReason } from './cards.js';
import { Id, NodeId, ThreadId, Timestamp, Urgency } from './common.js';
import { Approval, Node, RunStatus, RunTrigger, Thread } from './convo.js';
import { DreamPhase, DreamRunStatus } from './dream.js';
import { MapView } from './map.js';
import { ScheduleRunStatus } from './schedules.js';
import { AmbientState, SystemStatus } from './system.js';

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
  'app.installed': z.object({ app_id: z.string(), version: z.string(), connection_id: Id.nullable().optional() }),
  notification: z.object({
    title: z.string(),
    body: z.string(),
    urgency: Urgency,
    link: z.string().optional(),
    tag: z.string().optional(),
  }),
  'system.status': z.object({ status: SystemStatus.partial() }),
  'ambient.state': z.object({ state: AmbientState, theme: z.string().optional(), until: Timestamp.optional() }),
} as const;

export type EventType = keyof typeof EVENT_PAYLOADS;
export const EVENT_TYPES = Object.keys(EVENT_PAYLOADS) as EventType[];
export const EventType = z.enum(EVENT_TYPES as [EventType, ...EventType[]]);

export type EventPayload<T extends EventType> = z.infer<(typeof EVENT_PAYLOADS)[T]>;
export type EventPayloadInput<T extends EventType> = z.input<(typeof EVENT_PAYLOADS)[T]>;

/**
 * Event types that are never written to the `events` table. They do not advance the replay cursor:
 * their `seq` is the seq of the most recent persisted event, so an SSE client whose Last-Event-ID
 * came from one of them replays exactly the persisted events it has not seen. Consequently seqs
 * are unique and strictly increasing only among persisted events; SSE dedupe of replayed vs live
 * events must compare seqs of persisted events only.
 */
export const EPHEMERAL_EVENTS: ReadonlySet<EventType> = new Set<EventType>(['node.delta']);

/** A bus event as delivered to listeners and SSE clients. */
export type BusEvent<T extends EventType = EventType> = {
  [K in T]: { seq: number; ts: number; type: K; payload: EventPayload<K> };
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
