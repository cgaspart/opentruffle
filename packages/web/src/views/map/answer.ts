import type { BusEvent, Citation, MessageNodeData, Node, RunStatus } from '@opentruffle/shared';

/**
 * The Map Ask answer (§4.11 Query, §5.3): `POST /map/query` returns an `answer_run_id` whose
 * agent run, in a transient side thread, streams a cited answer over the app-wide SSE stream.
 * This tracker folds those events into the answer shown in the bottom sheet.
 *
 * Events may arrive before the POST resolves (the run starts server-side first), so the tracker
 * buffers run-scoped events until it learns the run id, then replays the ones that match.
 */

export type AnswerPhase = 'searching' | 'answering' | 'done' | 'error' | 'no_answer';

export interface AnswerMessage {
  id: number;
  content: string;
  streaming: boolean;
  citations: Citation[];
}

export interface AnswerState {
  question: string;
  phase: AnswerPhase;
  runId: string | null;
  threadId: number | null;
  messages: AnswerMessage[];
  error: string | null;
}

export const initialAnswer = (question: string): AnswerState => ({
  question,
  phase: 'searching',
  runId: null,
  threadId: null,
  messages: [],
  error: null,
});

const RUNNING: readonly RunStatus[] = ['queued', 'running', 'interaction_required'];
const FAILED: Partial<Record<RunStatus, string>> = {
  error: 'The answer failed.',
  timeout: 'The answer took too long.',
  fence_lost: 'The answer was cut off.',
  interrupted: 'The answer was stopped.',
};

/** Run id of a run-scoped event (null for everything else). */
export function eventRunId(e: BusEvent): string | null {
  switch (e.type) {
    case 'node.created':
    case 'node.completed':
    case 'node.updated':
      return e.payload.node.run_id;
    case 'node.delta':
    case 'run.status':
      return e.payload.run_id;
    default:
      return null;
  }
}

const isAnswerNode = (n: Node) => n.role === 'assistant' && n.kind === 'message';

function citationsOf(n: Node): Citation[] {
  const data = (n.data ?? {}) as Partial<MessageNodeData>;
  return Array.isArray(data.citations) ? data.citations : [];
}

function upsertMessage(list: AnswerMessage[], n: Node, streaming: boolean): AnswerMessage[] {
  const next: AnswerMessage = {
    id: n.id,
    // A streaming node's stored content may lag the deltas already applied: keep the longer one.
    content: n.content,
    streaming,
    citations: citationsOf(n),
  };
  const i = list.findIndex((m) => m.id === n.id);
  if (i < 0) return [...list, next].sort((a, b) => a.id - b.id);
  const cur = list[i]!;
  const merged: AnswerMessage = {
    ...next,
    content: streaming && cur.content.length > n.content.length ? cur.content : n.content,
    citations: next.citations.length > 0 ? next.citations : cur.citations,
  };
  const out = [...list];
  out[i] = merged;
  return out;
}

/** Applies one event of the answer's run (callers filter by run id). */
export function reduceAnswer(s: AnswerState, e: BusEvent): AnswerState {
  switch (e.type) {
    case 'node.created':
    case 'node.updated':
    case 'node.completed': {
      const n = e.payload.node;
      const threadId = s.threadId ?? n.thread_id;
      if (!isAnswerNode(n)) return threadId === s.threadId ? s : { ...s, threadId };
      const streaming = e.type !== 'node.completed' && n.status === 'streaming';
      return {
        ...s,
        threadId,
        phase: s.phase === 'searching' ? 'answering' : s.phase,
        messages: upsertMessage(s.messages, n, streaming),
      };
    }
    case 'node.delta': {
      if (e.payload.channel !== 'text') return s;
      const i = s.messages.findIndex((m) => m.id === e.payload.node_id);
      // Deltas for tool or thinking nodes are not part of the answer.
      if (i < 0) return s;
      const out = [...s.messages];
      const m = out[i]!;
      out[i] = { ...m, content: m.content + e.payload.delta, streaming: true };
      return { ...s, messages: out, phase: s.phase === 'searching' ? 'answering' : s.phase };
    }
    case 'run.status': {
      const p = e.payload;
      const threadId = s.threadId ?? p.thread_id;
      if (RUNNING.includes(p.status)) {
        return { ...s, threadId, phase: s.phase === 'done' || s.phase === 'error' ? s.phase : 'answering' };
      }
      if (p.status === 'ok') {
        return {
          ...s,
          threadId,
          phase: 'done',
          messages: s.messages.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
        };
      }
      return {
        ...s,
        threadId,
        phase: 'error',
        error: p.error ?? FAILED[p.status] ?? 'The answer failed.',
        messages: s.messages.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
      };
    }
    default:
      return s;
  }
}

/** The answer text: every assistant message of the run, in order. */
export function answerText(s: AnswerState): string {
  return s.messages
    .map((m) => m.content.trim())
    .filter(Boolean)
    .join('\n\n');
}

/** All citations of the answer, deduplicated by owner. */
export function answerCitations(s: AnswerState): Citation[] {
  const seen = new Set<string>();
  const out: Citation[] = [];
  for (const m of s.messages) {
    for (const c of m.citations) {
      const k = `${c.owner_type}:${c.owner_id}:${c.node_id ?? ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(c);
    }
  }
  return out;
}

const BUFFER_LIMIT = 2000;

/**
 * Stateful wrapper: feed every bus event from the moment the question is sent; call `setRun`
 * once the query result names the run (or `noRun` when it has none).
 */
export class AnswerTracker {
  private state: AnswerState;
  private buffer: BusEvent[] = [];
  private listeners = new Set<(s: AnswerState) => void>();

  constructor(question: string) {
    this.state = initialAnswer(question);
  }

  get current(): AnswerState {
    return this.state;
  }

  subscribe(fn: (s: AnswerState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(next: AnswerState): void {
    if (next === this.state) return;
    this.state = next;
    for (const fn of [...this.listeners]) fn(next);
  }

  push(e: BusEvent): void {
    const run = eventRunId(e);
    if (run === null) return;
    if (this.state.runId === null) {
      if (this.state.phase !== 'searching') return;
      this.buffer.push(e);
      if (this.buffer.length > BUFFER_LIMIT) this.buffer.splice(0, this.buffer.length - BUFFER_LIMIT);
      return;
    }
    if (run === this.state.runId) this.set(reduceAnswer(this.state, e));
  }

  setRun(runId: string): void {
    let s: AnswerState = { ...this.state, runId, phase: 'answering' };
    for (const e of this.buffer) if (eventRunId(e) === runId) s = reduceAnswer(s, e);
    this.buffer = [];
    this.set(s);
  }

  /** The query found matches but started no answer run. */
  noRun(): void {
    this.buffer = [];
    this.set({ ...this.state, phase: 'no_answer' });
  }

  fail(message: string): void {
    this.buffer = [];
    this.set({ ...this.state, phase: 'error', error: message });
  }
}
