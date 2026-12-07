import { z } from 'zod';
import { Id, NodeId, ThreadId, Timestamp } from './common.js';
import { Citation } from './convo.js';

// ---------------------------------------------------------------------------
// Layer 2 memory (§1.4 L5–L11, §3.3, §4.6)
// ---------------------------------------------------------------------------

export const MemoryTrust = z.enum(['user', 'agent', 'external']);
export type MemoryTrust = z.infer<typeof MemoryTrust>;

export const MemoryKind = z.enum(['fact', 'episode', 'preference', 'decision']);
export type MemoryKind = z.infer<typeof MemoryKind>;

export const ProfileEntry = z.object({
  id: Id,
  key: z.string(),
  value: z.string(),
  source_node_ids: z.array(NodeId),
  valid_from: Timestamp.nullable().optional(),
  valid_to: Timestamp.nullable().optional(),
  superseded_by: Id.nullable().optional(),
  trust: MemoryTrust.optional(),
  created_at: Timestamp,
  updated_at: Timestamp,
  retired_at: Timestamp.nullable(),
});
export type ProfileEntry = z.infer<typeof ProfileEntry>;

export const MemoryCreatedBy = z.enum(['agent', 'user', 'app', 'review']);
export type MemoryCreatedBy = z.infer<typeof MemoryCreatedBy>;

export const Memory = z.object({
  id: Id,
  kind: MemoryKind.optional(),
  text: z.string(),
  tags: z.array(z.string()),
  entity_ids: z.array(Id),
  importance: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1).optional(),
  trust: MemoryTrust.optional(),
  valid_from: Timestamp.nullable().optional(),
  valid_to: Timestamp.nullable().optional(),
  source_node_ids: z.array(NodeId),
  superseded_by: Id.nullable(),
  retired_at: Timestamp.nullable(),
  retire_reason: z.string().nullable(),
  created_by: MemoryCreatedBy,
  created_at: Timestamp,
  updated_at: Timestamp,
});
export type Memory = z.infer<typeof Memory>;

export const InsightScope = z.enum(['global', 'thread', 'situational']);
export type InsightScope = z.infer<typeof InsightScope>;

export const Insight = z.object({
  id: Id,
  text: z.string(),
  scope: InsightScope,
  /** Thread id for 'thread' scope; situation descriptor for 'situational'. */
  scope_ref: z.string().nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
  retired_at: Timestamp.nullable(),
});
export type Insight = z.infer<typeof Insight>;

export const InsightOp = z.enum(['create', 'update', 'retire']);
export type InsightOp = z.infer<typeof InsightOp>;

export const CauseKind = z.enum([
  'feedback',
  'correction',
  'tool_error',
  'observation',
  'user_edit',
  'approval_rejected',
  'draft_edit',
  'review',
]);
export type CauseKind = z.infer<typeof CauseKind>;

export const InsightChange = z.object({
  id: Id,
  insight_id: Id,
  op: InsightOp,
  before_text: z.string().nullable(),
  after_text: z.string().nullable(),
  cause_kind: CauseKind,
  cause_node_ids: z.array(NodeId),
  created_at: Timestamp,
  /** dreams.id that consumed this change (null = not yet dreamed). */
  dreamed_in: Id.nullable(),
});
export type InsightChange = z.infer<typeof InsightChange>;

export const EntityKind = z.enum(['person', 'project', 'org', 'place', 'event', 'topic']);
export type EntityKind = z.infer<typeof EntityKind>;

export const Entity = z.object({
  id: Id,
  kind: EntityKind,
  name: z.string(),
  aliases: z.array(z.string()),
  summary: z.string().nullable(),
  avatar_attachment_id: z.string().nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
});
export type Entity = z.infer<typeof Entity>;

export const EntityLink = z.object({
  entity_id: Id,
  /** 'node' | 'memory' | 'context_item' | 'attachment' | 'entity' | 'map_item' | 'card' */
  target_type: z.string(),
  target_id: z.string(),
  /** e.g. 'mentions' | 'member_of' | 'attendee' | 'about' | 'filed_in' */
  rel: z.string(),
  weight: z.number(),
  valid_from: Timestamp.nullable(),
  valid_to: Timestamp.nullable(),
});
export type EntityLink = z.infer<typeof EntityLink>;

export const EntityWithLinks = Entity.extend({ links: z.array(EntityLink), memories: z.array(Memory).optional() });
export type EntityWithLinks = z.infer<typeof EntityWithLinks>;

// ---------------------------------------------------------------------------
// Retrieval index (§4.6)
// ---------------------------------------------------------------------------

export const ChunkOwnerType = z.enum([
  'node',
  'memory',
  'profile',
  'context_item',
  'attachment',
  'caption',
  'document',
  'entity',
]);
export type ChunkOwnerType = z.infer<typeof ChunkOwnerType>;

export const ChunkOwner = z.object({ type: ChunkOwnerType, id: z.string() });
export type ChunkOwner = z.infer<typeof ChunkOwner>;

export const RetrieveOpts = z.object({
  limit: z.number().int().positive().optional(),
  types: z.array(ChunkOwnerType).optional(),
  kinds: z.array(MemoryKind).optional(),
  thread_id: ThreadId.optional(),
  from: Timestamp.optional(),
  to: Timestamp.optional(),
  /** Point-in-time query: match facts whose [valid_from, valid_to] covers this timestamp. */
  as_of: Timestamp.optional(),
  /** Include superseded/historical memories (defaults false unless `as_of` or past window is queried). */
  include_historical: z.boolean().optional(),
  budget_tokens: z.number().int().positive().optional(),
  /** Set false to skip the vector leg (e.g. air-gapped embeds down). */
  vector: z.boolean().optional(),
  /** Entity-graph traversal depth (0 disables graph leg; default 2). */
  graph_hops: z.number().int().min(0).max(3).optional(),
  /** Set false to skip cross-encoder reranking. */
  rerank: z.boolean().optional(),
  mmr_lambda: z.number().min(0).max(1).optional(),
  tags: z.array(z.string()).optional(),
});
export type RetrieveOpts = z.infer<typeof RetrieveOpts>;

export const RetrievedItem = z.object({
  owner: ChunkOwner,
  chunk_id: z.number().int(),
  text: z.string(),
  score: z.number(),
  occurred_at: Timestamp.nullable(),
  kind: MemoryKind.optional(),
  trust: MemoryTrust.optional(),
  valid_from: Timestamp.nullable().optional(),
  valid_to: Timestamp.nullable().optional(),
  /** Source metadata for citation chips. */
  citation: Citation,
});
export type RetrievedItem = z.infer<typeof RetrievedItem>;

/** What MemoryApi.recallFor returns for context assembly item 8 (§4.4). */
export const RecallPack = z.object({
  memories: z.array(RetrievedItem),
  history: z.array(RetrievedItem),
  tokens: z.number().int(),
  /** Rendered context node text. */
  text: z.string(),
  memory_ids: z.array(Id),
});
export type RecallPack = z.infer<typeof RecallPack>;

// ---------------------------------------------------------------------------
// Reflector output (§4.6 "Write") — used as the json_schema response format
// ---------------------------------------------------------------------------

export const ReflectorRelation = z.object({
  from: z.object({ kind: EntityKind, name: z.string() }),
  rel: z.string().min(1),
  to: z.object({ kind: EntityKind, name: z.string() }),
  valid_from: Timestamp.optional(),
  valid_to: Timestamp.optional(),
});
export type ReflectorRelation = z.infer<typeof ReflectorRelation>;

export const ReflectorOutput = z.object({
  profile: z
    .array(
      z.object({
        key: z.string(),
        value: z.string(),
        valid_from: Timestamp.optional(),
        source_node_ids: z.array(NodeId),
      }),
    )
    .default([]),
  memories: z
    .array(
      z.object({
        op: InsightOp,
        id: Id.optional(),
        kind: MemoryKind.optional(),
        text: z.string(),
        valid_from: Timestamp.optional(),
        valid_to: Timestamp.optional(),
        confidence: z.number().min(0).max(1).optional(),
        tags: z.array(z.string()).default([]),
        entities: z
          .array(z.object({ kind: EntityKind, name: z.string(), aliases: z.array(z.string()).optional() }))
          .default([]),
        source_node_ids: z.array(NodeId).default([]),
      }),
    )
    .default([]),
  relations: z.array(ReflectorRelation).optional(),
  insights: z
    .array(
      z.object({
        op: InsightOp,
        id: Id.optional(),
        text: z.string(),
        scope: InsightScope,
        scope_ref: z.string().optional(),
        cause_kind: CauseKind,
        cause_node_ids: z.array(NodeId).default([]),
      }),
    )
    .default([]),
  corrections: z
    .array(z.object({ old: z.string(), new: z.string(), source_node_ids: z.array(NodeId).default([]) }))
    .default([]),
});
export type ReflectorOutput = z.infer<typeof ReflectorOutput>;

export const Correction = ReflectorOutput.shape.corrections.unwrap().element;
export type Correction = z.infer<typeof Correction>;

/** Sweeper LLM response per candidate (§4.6 Sweeper). */
export const SweepRewrite = z.object({
  target_type: z.enum(['memory', 'profile', 'insight']),
  target_id: Id,
  action: z.enum(['rewrite', 'no_change', 'retire']),
  new_text: z.string().optional(),
  reason: z.string().optional(),
});
export type SweepRewrite = z.infer<typeof SweepRewrite>;

// ---------------------------------------------------------------------------
// Memory HTTP bodies (§3.4 Memory)
// ---------------------------------------------------------------------------

export const ProfileEntryCreate = z.object({ key: z.string().min(1), value: z.string().min(1) });
export const ProfileEntryUpdate = ProfileEntryCreate.partial();
export const MemoryCreate = z.object({
  text: z.string().min(1),
  kind: MemoryKind.optional(),
  tags: z.array(z.string()).default([]),
  entity_ids: z.array(Id).default([]),
  importance: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  valid_from: Timestamp.optional(),
  valid_to: Timestamp.optional(),
});
export const MemoryUpdate = z.object({
  text: z.string().min(1).optional(),
  kind: MemoryKind.optional(),
  tags: z.array(z.string()).optional(),
  entity_ids: z.array(Id).optional(),
  importance: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  valid_from: Timestamp.nullable().optional(),
  valid_to: Timestamp.nullable().optional(),
});
export const InsightUpdate = z.object({
  text: z.string().min(1).optional(),
  scope: InsightScope.optional(),
  scope_ref: z.string().nullable().optional(),
});
export const CustomInstructions = z.object({ text: z.string() });
export type ProfileEntryCreate = z.infer<typeof ProfileEntryCreate>;
export type ProfileEntryUpdate = z.infer<typeof ProfileEntryUpdate>;
export type MemoryCreate = z.input<typeof MemoryCreate>;
export type MemoryUpdate = z.infer<typeof MemoryUpdate>;
export type InsightUpdate = z.infer<typeof InsightUpdate>;
export type CustomInstructions = z.infer<typeof CustomInstructions>;

export const TagCount = z.object({ tag: z.string(), count: z.number().int() });
export type TagCount = z.infer<typeof TagCount>;
