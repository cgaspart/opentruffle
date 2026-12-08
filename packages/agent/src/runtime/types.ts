import type {
  ChatChunk,
  ChatEngine,
  ChatRequest,
  FinishReason,
  JSONSchema,
  SlotId,
  ToolResult,
  Usage,
} from '@opentruffle/shared';

/**
 * The agent loop behind a small interface (§0: pi wrapped behind `AgentRuntime` so it can be
 * replaced). The runtime owns loop control only: calling the engine, running tool calls (read-only
 * calls in parallel, writes sequentially), polling for steering and follow-up input, honouring
 * abort. Everything durable (context assembly, persistence, permissions, approvals) is supplied
 * by the caller through these callbacks, so the same run can be resumed later from the store.
 */
export interface AgentRuntime {
  readonly name: string;
  run(input: RuntimeRunInput): Promise<RuntimeOutcome>;
}

/** One provider request, fully assembled by the caller. */
export interface PreparedStep {
  step: number;
  request: ChatRequest;
  slot: SlotId;
}

export interface RuntimeTool {
  /** Engine function name. */
  name: string;
  label?: string;
  description: string;
  parameters: JSONSchema;
  /** Writes run one at a time: a batch containing any sequential tool runs sequentially. */
  sequential: boolean;
  execute(callId: string, args: unknown, signal: AbortSignal, progress: (msg: string) => void): Promise<ToolResult>;
}

export interface RuntimeToolCall {
  id: string;
  name: string;
  args: unknown;
}

export type ToolGateDecision =
  | { kind: 'allow' }
  /** The model gets `reason` as an error tool result. */
  | { kind: 'block'; reason: string }
  /** Parked on an approval: no result now; the run stops after this batch and resumes later. */
  | { kind: 'park' };

export interface StepEnd {
  step: number;
  finish: FinishReason;
  usage?: Usage;
  /** Engine error (stream failure); `finish` is 'error'. */
  error?: unknown;
  /** Milliseconds from request to first chunk. */
  ttftMs?: number;
}

export interface RuntimeRunInput {
  /** Run identifier used to namespace incoming engine tool_call_ids per (runId, step, index). */
  runId?: string;
  chat: ChatEngine;
  signal: AbortSignal;
  /** Remaining provider requests this invocation may make. */
  maxSteps: number;
  tools: RuntimeTool[];
  /** Called right before every provider request: assemble the context for the next step. */
  prepareStep(signal: AbortSignal): Promise<PreparedStep>;
  /** Every engine chunk of the current step, in order (persist deltas, emit node.delta). */
  onChunk(step: number, chunk: ChatChunk): Promise<void> | void;
  /** The step's response finished (successfully or not), before any tool runs. */
  onStepEnd(end: StepEnd): Promise<void> | void;
  /** Permission gate for a call; runs before execution. */
  beforeToolCall(call: RuntimeToolCall): Promise<ToolGateDecision>;
  onToolStart(call: RuntimeToolCall): Promise<void> | void;
  onToolProgress(call: RuntimeToolCall, msg: string): void;
  /**
   * A later call of a batch in which an earlier call parked: it is not executed now and gets no
   * result; the caller runs (or cancels) it in order once the earlier approval is decided.
   * Writes in a batch therefore never overtake an approval they may depend on.
   */
  onToolDeferred?(call: RuntimeToolCall): Promise<void> | void;
  /** A call finished (executed, blocked, or failed validation). Not called for parked or deferred calls. */
  onToolEnd(
    call: RuntimeToolCall,
    result: ToolResult,
    o: { durationMs?: number; blocked: boolean },
  ): Promise<void> | void;
  /** Deliver steering input queued while the step ran; true when something was delivered. */
  pollSteering(): Promise<boolean>;
  /** Like pollSteering, checked when the run would otherwise stop. */
  pollFollowUp(): Promise<boolean>;
}

export type RuntimeOutcome =
  /** The model answered without further tool calls. */
  | { kind: 'completed'; steps: number }
  /** A tool call is waiting for approval. */
  | { kind: 'parked'; steps: number }
  /** The signal was aborted (interrupt, timeout, preemption: the caller knows the reason). */
  | { kind: 'aborted'; steps: number }
  /** The step budget ran out while the model still wanted to call tools. */
  | { kind: 'max_steps'; steps: number }
  /** The engine failed (fence lost, HTTP error...). */
  | { kind: 'error'; steps: number; error: unknown };
