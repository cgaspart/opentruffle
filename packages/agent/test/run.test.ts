import { THREAD_IDS, type Tool } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { gate, type Harness, harness, provider, schema, until } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MAIN = THREAD_IDS.main;

describe('streaming', () => {
  it('streams thinking and text deltas, then persists the completed nodes', async () => {
    h = await harness();
    const { nodeId, runId } = await h.agent.send(MAIN, { text: 'hello there' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('Echo: hello there');

    const deltas = h.events.filter((e) => e.type === 'node.delta');
    const channels = new Set(deltas.map((e) => (e.type === 'node.delta' ? e.payload.channel : '')));
    expect(channels).toEqual(new Set(['thinking', 'text']));
    const textDeltas = deltas
      .filter((e) => e.type === 'node.delta' && e.payload.channel === 'text')
      .map((e) => (e.type === 'node.delta' ? e.payload.delta : ''))
      .join('');
    expect(textDeltas).toBe('Echo: hello there');

    const nodes = out.nodes.filter((n) => n.role === 'assistant');
    expect(nodes.map((n) => [n.kind, n.status])).toEqual([
      ['thinking', 'ok'],
      ['message', 'ok'],
    ]);
    expect(nodes[0]!.content).toBe('The user said: hello there');
    expect(h.events.some((e) => e.type === 'node.completed' && e.payload.node.id === nodes[1]!.id)).toBe(true);

    const run = h.agent.runs.get(runId)!;
    expect(run.slot).toBe(0);
    expect(run.metrics?.steps).toBe(1);
    expect(run.metrics?.completion_tokens).toBeGreaterThan(0);
    const statuses = h.events
      .filter((e) => e.type === 'run.status' && e.payload.run_id === runId)
      .map((e) => (e.type === 'run.status' ? e.payload.status : ''));
    expect(statuses).toEqual(['queued', 'running', 'ok']);

    // The user message precedes the run's nodes and the thread shows one unread answer.
    expect(nodes[0]!.id).toBeGreaterThan(nodeId);
    const thread = h.agent.threads.require(MAIN);
    expect(thread.unread_count).toBe(1);
    expect(thread.running).toBe(false);

    // The step manifest records the prompt that was sent.
    const step = h.agent.runs.step(runId, 0)!;
    expect(step.manifest.node_ids).toContain(nodeId);
    expect(step.completion_node_id).toBe(nodes[1]!.id);
    expect(h.agent.runs.toolset(step.manifest.toolset_hash)?.length).toBeGreaterThan(0);
  });

  it('marks the thread read after the run when a device is viewing it', async () => {
    h = await harness();
    h.agent.notePresence({ device_id: 'dev1', foreground: true, thread_id: MAIN });
    const { runId } = await h.agent.send(MAIN, { text: 'are you there' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(h.agent.threads.require(MAIN).unread_count).toBe(0);
  });
});

describe('tool loop', () => {
  it('runs a read-only tool and answers with its result', async () => {
    const seen: unknown[] = [];
    const lookup: Tool = {
      name: 'test_lookup',
      description: 'Look something up',
      inputSchema: schema({ q: { type: 'string' } }, ['q']),
      annotations: { readOnlyHint: true },
      async execute(args, ctx) {
        seen.push(args);
        ctx.progress('looking up');
        return { content: 'sunny, 21°C', citations: [{ owner_type: 'web', owner_id: 'wx1', title: 'Weather' }] };
      },
    };
    h = await harness({
      scenarios: [
        {
          name: 'call',
          match: { last_user_regex: 'weather', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_lookup', args: { q: 'Rome' } } }],
        },
        {
          name: 'answer',
          match: { last_user_regex: 'weather', has_tool_result: true, last_tool_name: 'test_lookup' },
          steps: [{ text: 'It is {{tool_result}}.' }],
        },
      ],
    });
    h.agent.registerProvider(provider('test', [lookup]));
    const { runId } = await h.agent.send(MAIN, { text: 'weather in Rome?' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('It is sunny, 21°C.');
    expect(seen).toEqual([{ q: 'Rome' }]);
    const kinds = out.nodes.map((n) => `${n.role}/${n.kind}`);
    expect(kinds).toEqual(['assistant/tool_call', 'event/action', 'tool/tool_result', 'assistant/message']);
    const action = out.nodes.find((n) => n.kind === 'action')!;
    expect(action.data).toMatchObject({ status: 'ok', tool: 'test_lookup', progress: 'looking up' });
    const final = out.nodes.at(-1)!;
    expect(final.data?.citations).toEqual([{ owner_type: 'web', owner_id: 'wx1', title: 'Weather' }]);
    expect(h.events.some((e) => e.type === 'node.delta' && e.payload.channel === 'progress')).toBe(true);
    expect(out.run.metrics?.steps).toBe(2);
    expect(out.run.metrics?.tool_calls).toBe(1);
    // read-only call allowed and audited
    const audit = h.db
      .prepare<{ action: string; details: string }>("SELECT * FROM audit_log WHERE action = 'tool.permission'")
      .all();
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!.details)).toMatchObject({ decision: 'allow', rule: 'allow' });
  });

  it('turns tool errors, unknown tools and invalid arguments into error results the model sees', async () => {
    const boom: Tool = {
      name: 'test_boom',
      description: 'Fails',
      inputSchema: schema({ n: { type: 'number' } }, ['n']),
      annotations: { readOnlyHint: true },
      async execute() {
        throw new Error('kaput');
      },
    };
    h = await harness({
      scenarios: [
        {
          name: 'calls',
          match: { last_user_regex: 'break', has_tool_result: false },
          steps: [
            { tool_call: { name: 'test_boom', args: { n: 1 } } },
            { tool_call: { name: 'nope_tool', args: {} } },
            { tool_call: { name: 'test_boom', args: { n: 'x' } } },
          ],
        },
        { name: 'after', match: { last_user_regex: 'break', has_tool_result: true }, steps: [{ text: 'done' }] },
      ],
    });
    h.agent.registerProvider(provider('test', [boom]));
    const { runId } = await h.agent.send(MAIN, { text: 'break things' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    const results = out.nodes.filter((n) => n.kind === 'tool_result');
    expect(results).toHaveLength(3);
    expect(results.every((r) => r.status === 'error' && r.data?.is_error === true)).toBe(true);
    expect(results.map((r) => r.content).join('\n')).toMatch(/kaput/);
    expect(results.map((r) => r.content).join('\n')).toMatch(/Unknown tool|not found/);
    // the next request carried all three results back to the model
    const last = h.mock.requests.at(-1)!.body.messages;
    expect(last.filter((m) => m.role === 'tool')).toHaveLength(3);
  });

  it('stops after the step budget', async () => {
    const t: Tool = {
      name: 'test_again',
      description: 'Loop',
      inputSchema: schema(),
      annotations: { readOnlyHint: true },
      execute: async () => ({ content: 'again' }),
    };
    h = await harness({
      limits: { maxSteps: 3 },
      scenarios: [
        { name: 'loop', match: { last_user_regex: 'loop' }, steps: [{ tool_call: { name: 'test_again', args: {} } }] },
      ],
    });
    h.agent.registerProvider(provider('test', [t]));
    const { runId } = await h.agent.send(MAIN, { text: 'loop forever' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('error');
    expect(out.run.error).toMatch(/3 steps/);
    expect(h.mock.requests).toHaveLength(3);
  });
});

describe('steer and queue', () => {
  function blockingTool(release: Promise<void>, started: () => void): Tool {
    return {
      name: 'test_slow',
      description: 'Slow',
      inputSchema: schema(),
      annotations: { readOnlyHint: true },
      async execute() {
        started();
        await release;
        return { content: 'slow done' };
      },
    };
  }

  it('injects steering messages before the next step of the active run', async () => {
    const release = gate();
    let started = false;
    h = await harness({
      scenarios: [
        {
          name: 'slow',
          match: { last_user_regex: 'long job', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_slow', args: {} } }],
        },
        { name: 'steered', match: { last_user_regex: 'salt' }, steps: [{ text: 'Adding salt too.' }] },
      ],
    });
    h.agent.registerProvider(provider('test', [blockingTool(release.promise, () => (started = true))]));
    const first = await h.agent.send(MAIN, { text: 'start the long job' });
    await until(() => started, 3000, 'tool start');
    const steer = await h.agent.send(MAIN, { text: 'also add salt', mode: 'steer' });
    expect(steer.runId).toBe(first.runId);
    expect(h.agent.nodes.get(steer.nodeId)!.status).toBe('pending');
    release.open();
    const out = await h.agent.waitRun(first.runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('Adding salt too.');
    const steered = h.agent.nodes.get(steer.nodeId)!;
    expect(steered.status).toBe('ok');
    // Ordered after the tool result, never between the call and its result.
    const result = out.nodes.find((n) => n.kind === 'tool_result')!;
    expect(steered.data?.injected_after).toBe(result.id);
    const req = h.mock.requests.at(-1)!.body.messages;
    expect(req.map((m) => m.role).slice(-3)).toEqual(['assistant', 'tool', 'user']);
    // Only one run happened.
    expect(h.agent.runs.byThread(MAIN, ['ok', 'queued', 'running'])).toHaveLength(1);
  });

  it('a steer sent just before the run is stopped is answered by the next run, not swallowed', async () => {
    const release = gate();
    let started = false;
    h = await harness({
      scenarios: [
        {
          name: 'slow',
          match: { last_user_regex: 'long job', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_slow', args: {} } }],
        },
        { name: 'steered', match: { last_user_regex: 'salt' }, steps: [{ text: 'Adding salt too.' }] },
      ],
    });
    h.agent.registerProvider(provider('test', [blockingTool(release.promise, () => (started = true))]));
    const first = await h.agent.send(MAIN, { text: 'start the long job' });
    await until(() => started, 3000, 'tool start');
    const steer = await h.agent.send(MAIN, { text: 'also add salt', mode: 'steer' });
    h.agent.interrupt(MAIN);
    release.open();
    const out = await h.agent.waitRun(first.runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('interrupted');
    // The stopped run did not take the message with it: a run of its own answers it.
    await until(() => h!.agent.runs.byThread(MAIN, ['ok']).length > 0, 5000, 'the follow-up run');
    const follow = await h.agent.waitRun(h.agent.runs.byThread(MAIN, ['ok'])[0]!.id, { timeoutMs: 5000 });
    expect(follow.finalText).toBe('Adding salt too.');
    expect(h.agent.nodes.get(steer.nodeId)!.status).toBe('ok');
  });

  it('a steer that arrives while the final answer streams gets one more step', async () => {
    h = await harness({
      scenarios: [
        {
          name: 'story',
          match: { last_user_regex: 'story' },
          tokens_per_second: 60,
          steps: [{ text: 'Once upon a time '.repeat(6) }],
        },
        { name: 'cats', match: { last_user_regex: 'cats' }, steps: [{ text: 'With cats, then.' }] },
      ],
    });
    const first = await h.agent.send(MAIN, { text: 'tell a story' });
    await until(() => h!.events.some((e) => e.type === 'node.delta'), 3000, 'first delta');
    const steer = await h.agent.send(MAIN, { text: 'make it about cats', mode: 'steer' });
    expect(steer.runId).toBe(first.runId);
    const out = await h.agent.waitRun(first.runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('With cats, then.');
    expect(out.run.metrics?.steps).toBe(2);
  });

  it('queues messages sent during a run into one follow-up run', async () => {
    const release = gate();
    let started = false;
    h = await harness({
      scenarios: [
        {
          name: 'slow',
          match: { last_user_regex: 'long job', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_slow', args: {} } }],
        },
        {
          name: 'slow-done',
          match: { last_user_regex: 'long job', has_tool_result: true },
          steps: [{ text: 'Job finished.' }],
        },
      ],
    });
    h.agent.registerProvider(provider('test', [blockingTool(release.promise, () => (started = true))]));
    const first = await h.agent.send(MAIN, { text: 'start the long job' });
    await until(() => started, 3000, 'tool start');
    const q1 = await h.agent.send(MAIN, { text: 'first queued', mode: 'queue' });
    const q2 = await h.agent.send(MAIN, { text: 'second queued' });
    expect(q1.runId).not.toBe(first.runId);
    expect(q2.runId).toBe(q1.runId);
    expect(h.agent.runs.get(q1.runId)!.status).toBe('queued');
    expect(h.agent.threads.require(MAIN).running).toBe(true);
    release.open();
    const a = await h.agent.waitRun(first.runId, { timeoutMs: 5000 });
    expect(a.finalText).toBe('Job finished.');
    const b = await h.agent.waitRun(q1.runId, { timeoutMs: 5000 });
    expect(b.run.status).toBe('ok');
    expect(b.finalText).toBe('Echo: second queued');
    // Both queued messages were delivered after the first run's answer.
    const answer = a.nodes.at(-1)!;
    for (const id of [q1.nodeId, q2.nodeId]) {
      const n = h.agent.nodes.get(id)!;
      expect(n.status).toBe('ok');
      expect(n.data?.injected_after).toBe(answer.id);
    }
    const userMsgs = h.mock.requests.at(-1)!.body.messages.filter((m) => m.role === 'user');
    expect(userMsgs.map((m) => m.content)).toEqual(['start the long job', 'first queued', 'second queued']);
  });
});

describe('interrupt and limits', () => {
  it('interrupt aborts the stream, keeps the partial answer and ends interrupted', async () => {
    h = await harness({
      tokensPerSecond: 40,
      scenarios: [{ name: 'long', match: { last_user_regex: 'essay' }, steps: [{ text: 'word '.repeat(400) }] }],
    });
    const { runId } = await h.agent.send(MAIN, { text: 'write an essay' });
    await until(() => h!.events.some((e) => e.type === 'node.delta'), 3000, 'first delta');
    h.agent.interrupt(MAIN);
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('interrupted');
    const msg = out.nodes.find((n) => n.kind === 'message')!;
    expect(msg.status).toBe('interrupted');
    expect(msg.content.length).toBeGreaterThan(0);
    expect(msg.content.length).toBeLessThan('word '.repeat(400).length);
    // An interrupted answer is still part of the context of the next turn.
    const next = await h.agent.send(MAIN, { text: 'ok stop' });
    await h.agent.waitRun(next.runId, { timeoutMs: 5000 });
    const roles = h.mock.requests.at(-1)!.body.messages.map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
  });

  it('ends a run that exceeds the wall clock with status timeout', async () => {
    const release = gate();
    let started = false;
    const t: Tool = {
      name: 'test_hang',
      description: 'Hangs until aborted',
      inputSchema: schema(),
      annotations: { readOnlyHint: true },
      execute: (_a, ctx) =>
        new Promise((resolve) => {
          started = true;
          ctx.signal.addEventListener('abort', () => resolve({ content: 'aborted', isError: true }));
          void release.promise.then(() => resolve({ content: 'released' }));
        }),
    };
    h = await harness({
      scenarios: [
        { name: 'hang', match: { last_user_regex: 'hang' }, steps: [{ tool_call: { name: 'test_hang', args: {} } }] },
      ],
    });
    h.agent.registerProvider(provider('test', [t]));
    const { runId } = await h.agent.send(MAIN, { text: 'hang please' });
    await until(() => started, 3000, 'tool start');
    h.clock.advance(10 * 60_000);
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('timeout');
    expect(out.run.error).toMatch(/wall clock/);
    const result = out.nodes.find((n) => n.kind === 'tool_result')!;
    expect(result.data?.is_error).toBe(true);
    release.open();
  });
});

describe('fence lost', () => {
  it('marks a run whose engine stream dropped fence_lost and retries it once', async () => {
    h = await harness();
    h.mock.injectFault('disconnect@2', 1, '/v1/chat');
    const { runId } = await h.agent.send(MAIN, { text: 'are we there yet' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    // waitRun follows the retry
    expect(out.run.id).not.toBe(runId);
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('Echo: are we there yet');
    const lost = h.agent.runs.get(runId)!;
    expect(lost.status).toBe('fence_lost');
    expect(h.agent.runs.retriedBy(runId)).toBe(out.run.id);
    // the lost partial output is not part of the retry's context
    const lostNodes = h.agent.nodes.query('SELECT * FROM nodes WHERE run_id = ?', runId);
    expect(lostNodes.every((n) => n.status === 'fence_lost')).toBe(true);
    const retryReq = h.mock.requests.at(-1)!.body.messages;
    expect(retryReq.map((m) => m.role)).toEqual(['system', 'user']);
  });

  it('marks runs left running by a crash fence_lost at boot and retries them', async () => {
    h = await harness({ recover: false });
    const run = h.agent.runs.create({ id: 'crashed-run', threadId: MAIN, trigger: 'user' });
    h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'before the crash' });
    h.agent.runs.update(run.id, { status: 'running' });
    h.agent.nodes.insert(MAIN, {
      role: 'assistant',
      kind: 'message',
      content: 'half',
      status: 'streaming',
      run_id: run.id,
    });
    h.agent.manager.recover();
    expect(h.agent.runs.get(run.id)!.status).toBe('fence_lost');
    const out = await h.agent.waitRun(run.id, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('Echo: before the crash');
  });
});
