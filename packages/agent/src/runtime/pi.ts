import {
  type AgentEvent,
  type AgentLoopConfig,
  type AgentMessage,
  type AgentTool,
  type AgentToolResult,
  runAgentLoopContinue,
  type StreamFn,
} from '@earendil-works/pi-agent-core';
import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type JsonObject,
  type Message,
  type Model,
  type ToolCall as PiToolCall,
  type Usage as PiUsage,
  type TextContent,
  type ThinkingContent,
  validateToolArguments,
} from '@earendil-works/pi-ai';
import type { ChatChunk, FinishReason, JSONSchema, ToolResult, Usage } from '@opentruffle/shared';
import type { AgentRuntime, PreparedStep, RuntimeOutcome, RuntimeRunInput, RuntimeToolCall, StepEnd } from './types.js';

/**
 * pi (`@earendil-works/pi-agent-core` + `pi-ai` 1.8.0) behind AgentRuntime (§4.1).
 *
 * pi runs the loop: turn scheduling, tool execution (parallel unless a batch contains a
 * sequential tool), argument validation and coercion, `beforeToolCall` hooks, steering and
 * follow-up queues, abort. Two adaptations keep opentruffle in charge of everything durable:
 *
 * - `prepareRequest` runs before every provider request and asks the caller to assemble the step
 *   from the store (§4.4). The assembled ChatRequest is what reaches the engine — pi's own
 *   transcript only drives loop control, so prompt bytes never depend on pi's message model.
 * - `streamFn` adapts our ChatEngine (llama-server / Gufo, slot-pinned) to pi's assistant event
 *   stream instead of pi-ai's HTTP providers, so slots, LoRA scales and fence detection stay in
 *   `inference`.
 *
 * Approval parking blocks the call with `terminate` and ends the turn (`finishTurn`); later calls
 * of the same batch are deferred (blocked without a result). The caller resumes the run later
 * through a fresh `run()` once the approval is decided, after running the parked and deferred
 * calls in order.
 */
export function createPiRuntime(): AgentRuntime {
  return { name: 'pi', run: runWithPi };
}

const PI_API = 'opentruffle-engine';

const MODEL: Model<typeof PI_API> = {
  id: 'core',
  name: 'opentruffle core',
  api: PI_API,
  provider: 'opentruffle',
  baseUrl: '',
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: true,
  contextWindow: 131_072,
  maxTokens: 32_768,
};

/** Validate (and coerce) arguments against a JSON Schema with pi's validator; throws on mismatch. */
export function validateArgs(name: string, schema: JSONSchema, args: unknown): unknown {
  return validateToolArguments(
    { name, description: '', parameters: schema },
    {
      type: 'toolCall',
      id: 'validate',
      name,
      arguments: (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as JsonObject,
    },
  );
}

const zeroUsage = (): PiUsage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const toPiUsage = (u: Usage): PiUsage => ({
  ...zeroUsage(),
  input: u.prompt_tokens,
  output: u.completion_tokens,
  cacheRead: u.cached_tokens ?? 0,
  totalTokens: u.prompt_tokens + u.completion_tokens,
});

const marker = (text: string): AgentMessage => ({ role: 'user', content: text, timestamp: Date.now() });

function toToolResult(r: AgentToolResult<unknown> | undefined, isError: boolean): ToolResult {
  const details = r?.details as Partial<ToolResult> | undefined;
  if (details && typeof details === 'object' && typeof details.content === 'string') {
    return { ...(details as ToolResult), isError: isError || details.isError === true };
  }
  const text = (r?.content ?? [])
    .map((c) => (c.type === 'text' ? c.text : '[image]'))
    .join('\n')
    .trim();
  return { content: text || (isError ? 'Tool failed.' : ''), isError };
}

async function runWithPi(input: RuntimeRunInput): Promise<RuntimeOutcome> {
  let steps = 0;
  let parked = false;
  let maxedOut = false;
  let engineError: unknown;
  let prepared: PreparedStep | undefined;
  const calls = new Map<string, RuntimeToolCall>();
  const parkedIds = new Set<string>();
  const blockedIds = new Set<string>();

  const tools: AgentTool[] = input.tools.map((t) => ({
    name: t.name,
    label: t.label ?? t.name,
    description: t.description,
    parameters: t.parameters as object,
    executionMode: t.sequential ? 'sequential' : 'parallel',
    execute: async (id, params, signal) => {
      const call = calls.get(id) ?? { id, name: t.name, args: params };
      const res = await t.execute(id, params, signal ?? input.signal, (msg) => input.onToolProgress(call, msg));
      return {
        content: [{ type: 'text', text: res.content }],
        // biome-ignore lint/suspicious/noExplicitAny: the ToolResult rides through pi untouched
        details: res as any,
        isError: res.isError === true,
      };
    },
  }));

  const streamFn: StreamFn = (_model, _context, options) => {
    if (!prepared) throw new Error('streamFn called before prepareRequest');
    return pump(prepared, options?.signal ?? input.signal);
  };

  const pump = (p: PreparedStep, signal: AbortSignal): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    const partial: AssistantMessage = {
      role: 'assistant',
      content: [],
      api: PI_API,
      provider: MODEL.provider,
      model: MODEL.id,
      usage: zeroUsage(),
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    void (async () => {
      stream.push({ type: 'start', partial });
      const runTag = (input.runId ?? `r${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 28);
      const stepCallIds = new Map<number, string>();
      const finishedCallIds = new Set<string>();
      const namespaceCallId = (index: number, finalize: boolean): string => {
        let id = stepCallIds.get(index);
        if (!id) {
          id = `${runTag}_s${p.step}_i${index}`;
          stepCallIds.set(index, id);
        }
        if (finalize) {
          if (finishedCallIds.has(id)) {
            let n = 1;
            while (finishedCallIds.has(`${id}_${n}`)) n++;
            id = `${id}_${n}`;
          }
          finishedCallIds.add(id);
        }
        return id;
      };
      let text = -1;
      let thinking = -1;
      let finish: FinishReason | undefined;
      let usage: Usage | undefined;
      let hasCalls = false;
      const started = performance.now();
      let ttftMs: number | undefined;
      const end: StepEnd = { step: p.step, finish: 'stop' };
      try {
        for await (const rawChunk of input.chat.chat(p.request, { signal, slot: p.slot })) {
          ttftMs ??= Math.round(performance.now() - started);
          let chunk: ChatChunk = rawChunk as ChatChunk;
          if (chunk.type === 'tool_call_delta') {
            chunk = { ...chunk, id: namespaceCallId(chunk.index, false) };
          } else if (chunk.type === 'tool_call') {
            const id = namespaceCallId(chunk.index, true);
            chunk = { ...chunk, call: { ...chunk.call, id } };
          }
          await input.onChunk(p.step, chunk);
          switch (chunk.type) {
            case 'thinking': {
              if (thinking < 0) {
                thinking = partial.content.push({ type: 'thinking', thinking: '' }) - 1;
                stream.push({ type: 'thinking_start', contentIndex: thinking, partial });
              }
              (partial.content[thinking] as ThinkingContent).thinking += chunk.delta;
              stream.push({ type: 'thinking_delta', contentIndex: thinking, delta: chunk.delta, partial });
              break;
            }
            case 'text': {
              if (text < 0) {
                text = partial.content.push({ type: 'text', text: '' }) - 1;
                stream.push({ type: 'text_start', contentIndex: text, partial });
              }
              (partial.content[text] as TextContent).text += chunk.delta;
              stream.push({ type: 'text_delta', contentIndex: text, delta: chunk.delta, partial });
              break;
            }
            case 'tool_call': {
              let args: JsonObject = {};
              let argumentsError: string | undefined;
              try {
                const parsed = JSON.parse(chunk.call.function.arguments || '{}') as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as JsonObject;
                else argumentsError = `arguments must be a JSON object, got: ${chunk.call.function.arguments}`;
              } catch {
                argumentsError = `arguments are not valid JSON: ${chunk.call.function.arguments}`;
              }
              const block: PiToolCall = {
                type: 'toolCall',
                id: chunk.call.id,
                name: chunk.call.function.name,
                arguments: args,
                ...(argumentsError ? { argumentsError } : {}),
              };
              const idx = partial.content.push(block) - 1;
              hasCalls = true;
              stream.push({ type: 'toolcall_start', contentIndex: idx, partial });
              stream.push({ type: 'toolcall_end', contentIndex: idx, toolCall: block, partial });
              break;
            }
            case 'usage':
              usage = chunk.usage;
              partial.usage = toPiUsage(chunk.usage);
              break;
            case 'done':
              finish = chunk.finish_reason;
              break;
            default:
              break;
          }
        }
        if (text >= 0) {
          stream.push({
            type: 'text_end',
            contentIndex: text,
            content: (partial.content[text] as TextContent).text,
            partial,
          });
        }
        if (thinking >= 0) {
          stream.push({
            type: 'thinking_end',
            contentIndex: thinking,
            content: (partial.content[thinking] as ThinkingContent).thinking,
            partial,
          });
        }
        end.finish = finish ?? (signal.aborted ? 'abort' : hasCalls ? 'tool_calls' : 'stop');
        if (usage) end.usage = usage;
        if (ttftMs !== undefined) end.ttftMs = ttftMs;
        if (end.finish === 'error') end.error = new Error('the engine reported an error');
        if (end.finish === 'abort' && !signal.aborted) end.error = new Error('the engine aborted the response');
        const emptyLengthTruncation = end.finish === 'length' && text < 0 && !hasCalls;
        if (emptyLengthTruncation) {
          end.error = new Error(
            'the response was truncated at the context limit before producing a reply; the conversation is being compacted, send the message again in a moment',
          );
        }
        await input.onStepEnd(end);
        if (end.finish === 'abort' || end.finish === 'error' || emptyLengthTruncation) {
          partial.stopReason = end.finish === 'abort' && signal.aborted ? 'aborted' : 'error';
          if (end.error) {
            engineError = end.error;
            partial.errorMessage = (end.error as Error).message;
          }
          stream.push({ type: 'error', reason: partial.stopReason as 'aborted' | 'error', error: partial });
          return;
        }
        partial.stopReason = end.finish === 'length' ? 'length' : hasCalls ? 'toolUse' : 'stop';
        stream.push({ type: 'done', reason: partial.stopReason as 'stop' | 'length' | 'toolUse', message: partial });
      } catch (err) {
        const aborted = signal.aborted;
        if (!aborted) engineError = err;
        end.finish = aborted ? 'abort' : 'error';
        if (!aborted) end.error = err;
        if (usage) end.usage = usage;
        try {
          await input.onStepEnd(end);
        } catch (e) {
          engineError ??= e;
        }
        partial.stopReason = aborted ? 'aborted' : 'error';
        partial.errorMessage = (err as Error)?.message ?? String(err);
        stream.push({ type: 'error', reason: aborted ? 'aborted' : 'error', error: partial });
      }
    })();
    return stream;
  };

  const emit = async (e: AgentEvent): Promise<void> => {
    if (e.type === 'tool_execution_start') {
      const call = calls.get(e.toolCallId) ?? { id: e.toolCallId, name: e.toolName, args: e.args };
      calls.set(e.toolCallId, call);
      await input.onToolStart(call);
    } else if (e.type === 'tool_execution_end') {
      if (parkedIds.has(e.toolCallId)) return;
      const call = calls.get(e.toolCallId) ?? { id: e.toolCallId, name: e.toolName, args: undefined };
      await input.onToolEnd(call, toToolResult(e.result as AgentToolResult<unknown>, e.isError), {
        ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
        blocked: blockedIds.has(e.toolCallId) || e.durationMs === undefined,
      });
    }
  };

  const config: AgentLoopConfig = {
    model: MODEL,
    toolExecution: 'parallel',
    convertToLlm: (messages) =>
      messages.filter(
        (m): m is Message =>
          m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult' || m.role === 'system',
      ),
    prepareRequest: async (_req, signal) => {
      parkedIds.clear();
      blockedIds.clear();
      calls.clear();
      prepared = await input.prepareStep(signal ?? input.signal);
      steps++;
      return undefined;
    },
    beforeToolCall: async ({ toolCall, args }) => {
      const call: RuntimeToolCall = { id: toolCall.id, name: toolCall.name, args };
      calls.set(toolCall.id, call);
      if (parked) {
        // pi prepares and executes every remaining call of the batch; once one call waits for
        // approval, later ones must not run ahead of it (they may depend on it).
        parkedIds.add(toolCall.id);
        await input.onToolDeferred?.(call);
        return { block: true, reason: 'Waiting for the approval of an earlier call.', terminate: true };
      }
      const d = await input.beforeToolCall(call);
      if (d.kind === 'allow') return undefined;
      if (d.kind === 'block') {
        blockedIds.add(toolCall.id);
        return { block: true, reason: d.reason };
      }
      parked = true;
      parkedIds.add(toolCall.id);
      return { block: true, reason: 'Waiting for the user to approve this action.', terminate: true };
    },
    finishTurn: async ({ message }) => {
      if (message.stopReason === 'error' || message.stopReason === 'aborted') return undefined;
      if (parked) return { action: 'end' };
      const hasCalls = message.content.some((c) => c.type === 'toolCall');
      if (hasCalls && steps >= input.maxSteps) {
        maxedOut = true;
        return { action: 'end' };
      }
      return undefined;
    },
    getSteeringMessages: async () => {
      if (steps >= input.maxSteps) return [];
      return (await input.pollSteering()) ? [marker('(steering input)')] : [];
    },
    getFollowUpMessages: async () => {
      if (parked || maxedOut || steps >= input.maxSteps) return [];
      return (await input.pollFollowUp()) ? [marker('(follow-up input)')] : [];
    },
  };

  try {
    await runAgentLoopContinue(
      { messages: [marker('(context is assembled by opentruffle before each request)')], tools },
      config,
      emit,
      input.signal,
      streamFn,
    );
  } catch (err) {
    if (input.signal.aborted) return { kind: 'aborted', steps };
    return { kind: 'error', steps, error: err };
  }
  if (input.signal.aborted) return { kind: 'aborted', steps };
  if (engineError !== undefined) return { kind: 'error', steps, error: engineError };
  if (parked) return { kind: 'parked', steps };
  if (maxedOut) return { kind: 'max_steps', steps };
  return { kind: 'completed', steps };
}
