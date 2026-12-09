import { z } from 'zod';
import { Id, NodeId, TimeOfDay, Timestamp } from './common.js';
import { AssistantChatMessage, ChatMessage, ToolSpec } from './inference.js';

// ---------------------------------------------------------------------------
// Dream: Layer 3 (§1.4 L12–L22, §3.3 dreams/lessons/adapters, §4.7)
// ---------------------------------------------------------------------------

/** `dreams.status` — the per-night state machine (§4.7.1). */
export const DreamRunStatus = z.enum([
  'scheduled',
  'generating',
  'awaiting_review',
  'training',
  'evaluating',
  'promoted',
  'rejected',
  'skipped',
  'aborted',
  'failed',
]);
export type DreamRunStatus = z.infer<typeof DreamRunStatus>;

export const DreamDuration = z.enum(['light', 'regular', 'deep']);
export type DreamDuration = z.infer<typeof DreamDuration>;

/** `weights` = full Dream; `insights_only` = smoke test failed; `disabled_profile` = turbo/max engine profile. */
export const DreamMode = z.enum(['weights', 'insights_only', 'disabled_profile', 'disabled']);
export type DreamMode = z.infer<typeof DreamMode>;

export const DreamPhase = z.enum([
  'generating',
  'linting',
  'exporting',
  'stopping_engines',
  'teacher',
  'training',
  'evals_likelihood',
  'converting',
  'evals_generation',
  'gating',
  'summarising',
  'restoring',
]);
export type DreamPhase = z.infer<typeof DreamPhase>;

/** Orb palette: hex colours, accumulated across adapters (§4.7.5 Summary). */
export const Palette = z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/));
export type Palette = z.infer<typeof Palette>;

export const LessonCategory = z.enum(['intent', 'preference', 'voice', 'tool_use', 'recovery', 'grounding']);
export type LessonCategory = z.infer<typeof LessonCategory>;

export const LessonSplit = z.enum(['train', 'heldout']);
export type LessonSplit = z.infer<typeof LessonSplit>;

export const LessonLint = z.object({
  ok: z.boolean(),
  overlap6: z.number(),
  post_moment_hits: z.array(z.string()),
  too_long: z.boolean(),
  reasons: z.array(z.string()),
});
export type LessonLint = z.infer<typeof LessonLint>;

export const Lesson = z.object({
  id: Id,
  dream_id: Id.nullable(),
  moment_node_id: NodeId,
  moment_run_id: Id.nullable(),
  moment_step: z.number().int().nullable(),
  insight_change_id: Id.nullable(),
  category: LessonCategory,
  text: z.string().max(600),
  /** Other moments (node ids) where the same lesson applies (max 8). */
  applies_to: z.array(NodeId),
  split: LessonSplit,
  lint: LessonLint.nullable(),
  rejected: z.boolean(),
  created_at: Timestamp,
});
export type Lesson = z.infer<typeof Lesson>;

export const EvalKind = z.enum(['likelihood', 'generation', 'personalization']);
export type EvalKind = z.infer<typeof EvalKind>;

/** The 15 likelihood metrics, 2 generation evals and 3 personalization metrics (§4.7.5). */
export const EVAL_METRICS = {
  likelihood: [
    'fineweb_edu_ppl',
    'wikitext_ppl',
    'mmlu_pro',
    'arc_challenge',
    'hellaswag',
    'gsm8k_gold_ll',
    'math500_gold_ll',
    'mbpp_ppl',
    'humaneval_ppl',
    'hermes_fc_traj_ppl',
    'bfcl_traj_ppl',
    'multiturn_chat_ppl',
    'flores_ppl',
    'needle_16k_ll',
    'refusal_pref_ll',
  ],
  generation: ['ifeval', 'hermes_fc'],
  personalization: ['gold_ppl', 'preference_margin', 'authorship_margin'],
} as const;
export type EvalMetricName =
  | (typeof EVAL_METRICS.likelihood)[number]
  | (typeof EVAL_METRICS.generation)[number]
  | (typeof EVAL_METRICS.personalization)[number];

export const EvalResult = z.object({
  metric: z.string(),
  kind: EvalKind,
  /** 'ppl' metrics: relative δ +1.5%; 'accuracy': −1.0 pt; 'generation': −2.0 pt (§4.7.5). */
  measure: z.enum(['ppl', 'accuracy', 'loglik', 'generation', 'margin']),
  higher_is_better: z.boolean(),
  candidate: z.number(),
  best: z.number(),
  delta: z.number(),
  /** Paired-bootstrap standard error of the delta (1,000 resamples). */
  se: z.number().finite().nonnegative(),
  regressed: z.boolean(),
  improved: z.boolean(),
  n: z.number().int().optional(),
});
export type EvalResult = z.infer<typeof EvalResult>;

export const GateDecision = z.object({
  decision: z.enum(['promote', 'reject']),
  reasons: z.array(z.string()),
  results: z.array(EvalResult),
});
export type GateDecision = z.infer<typeof GateDecision>;

export const Dream = z.object({
  id: Id,
  /** Local date `YYYY-MM-DD` of the night. */
  night: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status: DreamRunStatus,
  adapter_id: Id.nullable(),
  summary: z.string().nullable(),
  lessons_count: z.number().int().nonnegative(),
  scored_tokens: z.number().int().nullable(),
  duration_setting: DreamDuration.nullable(),
  palette: Palette.nullable(),
  evals: GateDecision.nullable(),
  log_path: z.string().nullable(),
  started_at: Timestamp.nullable(),
  ended_at: Timestamp.nullable(),
});
export type Dream = z.infer<typeof Dream>;

export const AdapterStatus = z.enum(['candidate', 'active', 'previous', 'retired', 'rejected']);
export type AdapterStatus = z.infer<typeof AdapterStatus>;

export const AdapterMetrics = z.object({
  train_loss: z.number().optional(),
  steps: z.number().int().optional(),
  scored_tokens: z.number().int().optional(),
  wall_s: z.number().optional(),
  peak_mem_gb: z.number().optional(),
  consolidation: z.boolean().optional(),
  gate: GateDecision.optional(),
});
export type AdapterMetrics = z.infer<typeof AdapterMetrics>;

export const Adapter = z.object({
  id: Id,
  dream_id: Id.nullable(),
  parent_id: Id.nullable(),
  base_model: z.string(),
  rank: z.number().int().positive(),
  path: z.string(),
  status: AdapterStatus,
  metrics: AdapterMetrics.nullable(),
  created_at: Timestamp,
  promoted_at: Timestamp.nullable(),
  palette: Palette.optional(),
});
export type Adapter = z.infer<typeof Adapter>;

/** `GET|PUT /dreams/settings` (§3.4). */
export const DreamSettings = z.object({
  window: z.tuple([TimeOfDay, TimeOfDay]),
  duration: DreamDuration,
  review_before: z.boolean(),
  enabled: z.boolean(),
});
export type DreamSettings = z.infer<typeof DreamSettings>;

/** DreamApi.status(): overall Dream state for the PWA and `ot`. */
export const DreamStatus = z.object({
  mode: DreamMode,
  mode_reason: z.string().nullable(),
  current: Dream.nullable(),
  phase: DreamPhase.nullable(),
  pct: z.number().min(0).max(100).nullable(),
  active_adapter_id: Id.nullable(),
  previous_adapter_id: Id.nullable(),
  pending_lessons: z.number().int().nonnegative(),
  next_window_start: Timestamp.nullable(),
  idle_since: Timestamp.nullable(),
  /** While training: when core is expected back ("Dreaming — back by 05:40"). */
  back_by: Timestamp.nullable(),
});
export type DreamStatus = z.infer<typeof DreamStatus>;

export const DreamDetail = z.object({
  dream: Dream,
  lessons: z.array(Lesson),
  adapter: Adapter.nullable(),
  parent_adapter: Adapter.nullable(),
});
export type DreamDetail = z.infer<typeof DreamDetail>;

// ---------------------------------------------------------------------------
// Datagen agent output (§4.7.2)
// ---------------------------------------------------------------------------

export const DatagenLessonOutput = z.object({
  lessons: z.array(
    z.object({
      moment_node_id: NodeId,
      insight_change_id: Id.optional(),
      category: LessonCategory,
      text: z.string(),
      applies_to: z.array(NodeId).max(8).default([]),
    }),
  ),
});
export type DatagenLessonOutput = z.infer<typeof DatagenLessonOutput>;

// ---------------------------------------------------------------------------
// Trainer contract: dream/<night>/config.json and dataset.jsonl (§4.7.3/4)
// Mirrored as pydantic models in python/dream-trainer (Chunk 10b). JSON Schemas generated from
// these zod schemas are committed under packages/shared/schemas/ (see json-schemas.ts); 10b's
// pytest validates its pydantic models and fixtures against them.
// ---------------------------------------------------------------------------

export const TrainerConfig = z.object({
  schema_version: z.literal(1),
  night: z.string(),
  base_model_dir: z.string().default('/base'),
  work_dir: z.string().default('/work'),
  adapters_dir: z.string().default('/adapters'),
  output_adapter_id: Id,
  /** Initialise from this adapter (continual training); null = from base (consolidation). */
  init_adapter_dir: z.string().nullable(),
  /** Teacher pre-pass uses the active adapter. */
  teacher_adapter_dir: z.string().nullable(),
  /** Best adapter evaluated against the candidate. */
  best_adapter_dir: z.string().nullable(),
  /** Unix ms wall-clock deadline for the whole trainer run. */
  deadline: Timestamp,
  consolidation: z.boolean().default(false),
  seed: z.number().int().default(1234),
  lora: z
    .object({
      r: z.number().int().default(16),
      alpha: z.number().int().default(32),
      dropout: z.number().default(0.05),
      target_regex: z.array(z.string()).optional(),
    })
    .prefault({}),
  loss: z
    .object({
      topk: z.number().int().default(64),
      edge_mask: z.number().int().default(4),
      gamma: z.number().default(8),
      beta: z.number().default(2),
      future_window: z.number().int().default(16),
      signal_top_frac: z.number().default(0.1),
      random_frac: z.number().default(0.05),
      anchor_frac: z.number().default(0.25),
    })
    .prefault({}),
  optim: z
    .object({
      lr: z.number().default(1e-4),
      warmup_frac: z.number().default(0.03),
      grad_clip: z.number().default(1.0),
      effective_batch: z.number().int().default(16),
      max_seq_len: z.number().int().default(8192),
    })
    .prefault({}),
  evals: z
    .object({
      pack_dir: z.string().default('/evals'),
      metrics: z.array(z.string()).optional(),
      bootstrap: z.number().int().default(1000),
    })
    .prefault({}),
  export: z.object({ gguf: z.boolean().default(true) }).prefault({}),
});
export type TrainerConfig = z.infer<typeof TrainerConfig>;
export type TrainerConfigInput = z.input<typeof TrainerConfig>;

/**
 * Extra arguments for the model's chat template, passed exactly as llama-server received them
 * (`chat_template_kwargs`), so Python renders the same token sequence the model saw at serve time
 * (e.g. `{enable_thinking: true}`). Empty object = template defaults.
 */
export const ChatTemplateKwargs = z.record(z.string(), z.unknown());
export type ChatTemplateKwargs = z.infer<typeof ChatTemplateKwargs>;

const RenderFields = {
  /** The `tools` array the model was prompted with (rebuilt from `run_steps.manifest.toolset_hash`). */
  tools: z.array(ToolSpec).default([]),
  chat_template_kwargs: ChatTemplateKwargs.default({}),
};

/**
 * One line of dataset.jsonl.
 *
 * Every prompt is rendered with the base model's chat template together with `tools` and
 * `chat_template_kwargs`; the scored target is appended as the final turn and only its tokens
 * are scored (§4.7.4 step 3). `completion` is the full recorded assistant turn, including any
 * `tool_calls` and `reasoning_content`, so tool_use/recovery lessons and tool-trajectory anchors
 * train on exactly what the model emitted.
 */
export const DatasetRecord = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('lesson'),
    id: z.string(),
    lesson_id: Id,
    category: LessonCategory,
    split: LessonSplit,
    moment_node_id: NodeId,
    student_prompt: z.array(ChatMessage),
    teacher_prompt: z.array(ChatMessage),
    completion: AssistantChatMessage,
    ...RenderFields,
  }),
  z.object({
    type: z.literal('anchor'),
    id: z.string(),
    source: z.enum(['bundled', 'user_unchanged']),
    prompt: z.array(ChatMessage),
    completion: AssistantChatMessage,
    ...RenderFields,
  }),
  /**
   * Held-out personalization item (§4.7.2 step 7, §4.7.5). The scored turn is appended to
   * `prompt` with role `target_role`:
   * - `gold` (target_role 'assistant'): `target` = the user-edited or approved final version;
   *   `contrast` = the model's first version (the spec's `original`). Feeds gold_ppl and
   *   preference_margin.
   * - `authored` (target_role 'user'): `target` = the user's real message; `contrast` = a generic
   *   rewrite generated by the core model. Feeds authorship_margin.
   */
  z.object({
    type: z.literal('personalization'),
    id: z.string(),
    lesson_id: Id.nullable(),
    kind: z.enum(['gold', 'authored']),
    target_role: z.enum(['assistant', 'user']),
    prompt: z.array(ChatMessage),
    target: z.string(),
    contrast: z.string(),
    ...RenderFields,
  }),
]);
export type DatasetRecord = z.infer<typeof DatasetRecord>;
export type DatasetRecordInput = z.input<typeof DatasetRecord>;

// ---------------------------------------------------------------------------
// Trainer output files. The orchestrator reads these files (the FakeTrainer of §7.3 writes them
// too); the stdout `eval` and `done` lines duplicate their content for live progress only.
//   /work/evals.json            = dream/<night>/evals.json      → TrainerEvalsFile
//   /adapters/<id>/metrics.json = adapters/<id>/metrics.json    → TrainerMetricsFile
// ---------------------------------------------------------------------------

/** `dream/<night>/evals.json`: likelihood and personalization results, candidate vs best (§4.7.5). */
export const TrainerEvalsFile = z.object({
  schema_version: z.literal(1),
  likelihood: z.array(EvalResult),
  personalization: z.array(EvalResult),
});
export type TrainerEvalsFile = z.infer<typeof TrainerEvalsFile>;

/** `adapters/<output_adapter_id>/metrics.json`, written last; its presence marks a complete adapter. */
export const TrainerMetricsFile = AdapterMetrics.extend({
  schema_version: z.literal(1),
  adapter_dir: z.string(),
  gguf_path: z.string().nullable(),
});
export type TrainerMetricsFile = z.infer<typeof TrainerMetricsFile>;

/**
 * Trainer stdout JSONL protocol, relayed as `dream.progress` events. `eval` and `done` lines
 * duplicate evals.json / metrics.json for live display; the files are authoritative.
 */
export const TrainerLine = z.discriminatedUnion('type', [
  z.object({ type: z.literal('progress'), phase: DreamPhase, pct: z.number(), line: z.string().optional() }),
  z.object({ type: z.literal('metric'), name: z.string(), value: z.number(), step: z.number().int().optional() }),
  z.object({ type: z.literal('eval'), result: EvalResult }),
  z.object({
    type: z.literal('done'),
    adapter_dir: z.string(),
    gguf_path: z.string().nullable(),
    metrics: AdapterMetrics,
  }),
  z.object({ type: z.literal('error'), message: z.string(), fatal: z.boolean().default(true) }),
]);
export type TrainerLine = z.infer<typeof TrainerLine>;

// ---------------------------------------------------------------------------
// Smoke test (§4.7.3 "ot dream doctor"): `<work>/doctor.json` and `POST /dreams/doctor`
// ---------------------------------------------------------------------------

export const DreamDoctorCheck = z.object({
  name: z.string(),
  /** False for failed and for skipped checks (a check that did not run never reads as a pass). */
  ok: z.boolean(),
  detail: z.string().default(''),
  status: z.enum(['ok', 'failed', 'skipped']).default('ok'),
});
export type DreamDoctorCheck = z.infer<typeof DreamDoctorCheck>;

/**
 * `doctor.json` written by the trainer's `doctor` command (ot_dream/doctor.py, mirrored by its
 * DoctorReport dataclass and checked against `schemas/trainer-doctor.schema.json`). `ok` is false
 * when a check failed (skipped checks do not fail it); `served` is true only when llama-server
 * loaded the adapter and answered a chat inside the trainer container. When it is false the Dream
 * orchestrator runs the serve check itself against the core engine.
 */
export const DreamDoctorReport = z.object({
  ok: z.boolean().default(true),
  served: z.boolean().default(false),
  checks: z.array(DreamDoctorCheck).default([]),
  /** LoRA target module name → matched module count. */
  targets: z.record(z.string(), z.number().int()).default({}),
  adapter_dir: z.string().nullable().default(null),
  gguf_path: z.string().nullable().default(null),
  max_seq_len: z.number().int().nullable().default(null),
  peak_mem_gb: z.number().nullable().default(null),
});
export type DreamDoctorReport = z.infer<typeof DreamDoctorReport>;

/** `POST /dreams/doctor` (`ot dream doctor`). Runs for minutes: it stops the core engine. */
export const DreamDoctorRequest = z.object({
  steps: z.number().int().min(1).max(100).optional(),
  max_seq_len: z.number().int().min(128).max(16_384).optional(),
});
export type DreamDoctorRequest = z.infer<typeof DreamDoctorRequest>;

export const DreamDoctorResult = z.object({
  ok: z.boolean(),
  /** The Dream mode the smoke test set (`insights_only` on failure). */
  mode: z.enum(['weights', 'insights_only']),
  reason: z.string().nullable(),
  previous_mode: DreamMode,
  report: DreamDoctorReport.nullable(),
  /** The orchestrator's own serve check (null when the trainer already served the adapter). */
  serve_check: z.object({ ok: z.boolean(), detail: z.string() }).nullable(),
  /** Set when the active profile has no weight updates (turbo/max): nothing was tested. */
  skipped: z.boolean().optional(),
});
export type DreamDoctorResult = z.infer<typeof DreamDoctorResult>;
