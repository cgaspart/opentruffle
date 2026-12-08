import type { BusEvent, Node } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  type AnswerState,
  AnswerTracker,
  answerCitations,
  answerText,
  eventRunId,
  initialAnswer,
  reduceAnswer,
} from '../../src/views/map/answer.ts';
import { node } from '../unit/helpers.ts';

let seq = 0;
const ev = <T extends BusEvent['type']>(type: T, payload: Extract<BusEvent, { type: T }>['payload']): BusEvent =>
  ({ seq: ++seq, ts: 0, type, payload }) as BusEvent;

const answerNode = (p: Partial<Node> = {}): Node =>
  node({ id: 50, thread_id: 77, run_id: 'run_a', role: 'assistant', kind: 'message', status: 'streaming', ...p });

describe('reduceAnswer', () => {
  it('streams an answer message and finishes on run ok', () => {
    let s: AnswerState = { ...initialAnswer('What was I doing last week?'), runId: 'run_a', phase: 'answering' };
    s = reduceAnswer(s, ev('node.created', { node: answerNode() }));
    s = reduceAnswer(s, ev('node.delta', { node_id: 50, run_id: 'run_a', channel: 'text', delta: 'You were ' }));
    s = reduceAnswer(s, ev('node.delta', { node_id: 50, run_id: 'run_a', channel: 'text', delta: 'launching.' }));
    expect(answerText(s)).toBe('You were launching.');
    expect(s.messages[0]!.streaming).toBe(true);
    expect(s.threadId).toBe(77);

    const done = answerNode({
      status: 'ok',
      content: 'You were launching the spring campaign.',
      data: { citations: [{ owner_type: 'memory', owner_id: 'm1', quote: 'spring campaign' }] },
    });
    s = reduceAnswer(s, ev('node.completed', { node: done }));
    s = reduceAnswer(s, ev('run.status', { run_id: 'run_a', thread_id: 77, trigger: 'worker', status: 'ok' }));
    expect(s.phase).toBe('done');
    expect(answerText(s)).toBe('You were launching the spring campaign.');
    expect(answerCitations(s)).toHaveLength(1);
    expect(s.messages[0]!.streaming).toBe(false);
  });

  it('ignores thinking/tool deltas and non-answer nodes', () => {
    let s: AnswerState = { ...initialAnswer('q'), runId: 'run_a' };
    s = reduceAnswer(s, ev('node.created', { node: answerNode({ id: 60, kind: 'tool_call' }) }));
    s = reduceAnswer(s, ev('node.delta', { node_id: 60, run_id: 'run_a', channel: 'tool_args', delta: '{}' }));
    s = reduceAnswer(s, ev('node.delta', { node_id: 61, run_id: 'run_a', channel: 'text', delta: 'x' }));
    expect(s.messages).toEqual([]);
    expect(s.threadId).toBe(77);
  });

  it('keeps streamed text when a late node.updated carries stale content', () => {
    let s: AnswerState = { ...initialAnswer('q'), runId: 'run_a' };
    s = reduceAnswer(s, ev('node.created', { node: answerNode() }));
    s = reduceAnswer(s, ev('node.delta', { node_id: 50, run_id: 'run_a', channel: 'text', delta: 'Hello there' }));
    s = reduceAnswer(s, ev('node.updated', { node: answerNode({ content: 'Hel' }) }));
    expect(answerText(s)).toBe('Hello there');
  });

  it('reports failures with the run error', () => {
    let s: AnswerState = { ...initialAnswer('q'), runId: 'run_a' };
    s = reduceAnswer(s, ev('run.status', { run_id: 'run_a', thread_id: 1, trigger: 'worker', status: 'timeout' }));
    expect(s.phase).toBe('error');
    expect(s.error).toBe('The answer took too long.');
    const t = reduceAnswer(
      { ...initialAnswer('q'), runId: 'run_a' },
      ev('run.status', { run_id: 'run_a', thread_id: 1, trigger: 'worker', status: 'error', error: 'engine down' }),
    );
    expect(t.error).toBe('engine down');
  });

  it('deduplicates citations across messages', () => {
    const c = { owner_type: 'node', owner_id: '9', node_id: 9 };
    const s = {
      ...initialAnswer('q'),
      messages: [
        { id: 1, content: 'a', streaming: false, citations: [c] },
        { id: 2, content: 'b', streaming: false, citations: [c, { owner_type: 'memory', owner_id: 'm' }] },
      ],
    };
    expect(answerCitations(s)).toHaveLength(2);
    expect(answerText(s)).toBe('a\n\nb');
  });

  it('extracts run ids only from run-scoped events', () => {
    expect(eventRunId(ev('node.created', { node: answerNode() }))).toBe('run_a');
    expect(eventRunId(ev('map.updated', { view: 'all', epoch: 2, full: true }))).toBeNull();
  });
});

describe('AnswerTracker', () => {
  it('buffers events that arrive before the query result names the run', () => {
    const t = new AnswerTracker('q');
    const seen: string[] = [];
    t.subscribe((s) => seen.push(s.phase));
    t.push(ev('node.created', { node: answerNode() }));
    t.push(ev('node.delta', { node_id: 50, run_id: 'run_a', channel: 'text', delta: 'Early ' }));
    t.push(ev('node.created', { node: answerNode({ id: 90, run_id: 'other' }) }));
    expect(t.current.phase).toBe('searching');
    t.setRun('run_a');
    expect(answerText(t.current)).toBe('Early');
    t.push(ev('node.delta', { node_id: 50, run_id: 'run_a', channel: 'text', delta: 'bird.' }));
    t.push(ev('node.delta', { node_id: 90, run_id: 'other', channel: 'text', delta: 'nope' }));
    expect(answerText(t.current)).toBe('Early bird.');
    expect(t.current.messages).toHaveLength(1);
    expect(seen.at(-1)).toBe('answering');
  });

  it('settles without a run or on failure', () => {
    const a = new AnswerTracker('q');
    a.noRun();
    expect(a.current.phase).toBe('no_answer');
    a.push(ev('node.created', { node: answerNode() }));
    expect(a.current.messages).toEqual([]);

    const b = new AnswerTracker('q');
    b.fail('Could not reach your box.');
    expect(b.current).toMatchObject({ phase: 'error', error: 'Could not reach your box.' });
  });

  it('stops notifying after unsubscribe', () => {
    const t = new AnswerTracker('q');
    let calls = 0;
    const off = t.subscribe(() => calls++);
    t.noRun();
    off();
    t.fail('x');
    expect(calls).toBe(1);
  });
});
