import { nullLogger } from '@opentruffle/kernel';
import {
  type ChatEngine,
  type ChatMessage,
  type MemoryApi,
  type NotificationDraft,
  type RetrievedItem,
  THREAD_IDS,
  type Tool,
} from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { extractUrls, previewFromFetch } from '../src/link-previews.js';
import { untilAborted, usedRecallCitations } from '../src/run-manager.js';
import { SlotManager } from '../src/slots.js';
import { createReviewer } from '../src/tools/reviewer.js';
import { estimateTokens } from '../src/util.js';
import { type Harness, harness, provider, schema, until } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MAIN = THREAD_IDS.main;
type Body = { messages: ChatMessage[] };

function payTool(order: string[]): Tool {
  return {
    name: 'test_pay',
    description: 'Pay an invoice',
    inputSchema: schema({ amount: { type: 'number' } }, ['amount']),
    annotations: { payment: true },
    async execute(args) {
      order.push('pay');
      return { content: `paid ${(args as { amount: number }).amount}` };
    },
  };
}

function receiptTool(order: string[]): Tool {
  return {
    name: 'test_receipt',
    description: 'Send the receipt',
    inputSchema: schema({ to: { type: 'string' } }, ['to']),
    annotations: { destructiveHint: true },
    async execute() {
      order.push('receipt');
      return { content: 'receipt sent' };
    },
  };
}

const batchScenarios = [
  {
    name: 'pay-and-receipt',
    match: { last_user_regex: 'invoice', has_tool_result: false },
    steps: [
      { tool_call: { name: 'test_pay', args: { amount: 50 } } },
      { tool_call: { name: 'test_receipt', args: { to: 'ana@example.com' } } },
    ],
  },
  {
    name: 'done',
    match: { last_user_regex: 'invoice', has_tool_result: true },
    steps: [{ text: 'Done: {{tool_result}}' }],
  },
];

describe('approvals in a batch', () => {
  it('defers later calls of the batch until the parked call is decided, then runs them in order', async () => {
    const order: string[] = [];
    h = await harness({ scenarios: batchScenarios, settings: { global_permission: 'read_write' } });
    h.agent.registerProvider(provider('test', [payTool(order), receiptTool(order)]));
    const { runId } = await h.agent.send(MAIN, { text: 'pay the invoice' });
    const parked = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(parked.run.status).toBe('interaction_required');
    expect(order).toEqual([]);
    expect(parked.nodes.filter((n) => n.kind === 'tool_result')).toHaveLength(0);
    const a = h.agent.approvals.forRun(runId)[0]!;
    h.agent.decideApproval(a.id, 'approve');
    await until(() => h!.agent.runs.get(runId)!.status === 'ok', 5000, 'resume');
    expect(order).toEqual(['pay', 'receipt']);
    const results = h.agent.nodes.query(
      "SELECT * FROM nodes WHERE run_id = ? AND kind = 'tool_result' ORDER BY id",
      runId,
    );
    expect(results.map((r) => r.content)).toEqual(['paid 50', 'receipt sent']);
  });

  it('does not run calls deferred behind a rejected payment', async () => {
    const order: string[] = [];
    h = await harness({ scenarios: batchScenarios, settings: { global_permission: 'read_write' } });
    h.agent.registerProvider(provider('test', [payTool(order), receiptTool(order)]));
    const { runId } = await h.agent.send(MAIN, { text: 'pay the invoice' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    const a = h.agent.approvals.forRun(runId)[0]!;
    h.agent.decideApproval(a.id, 'reject', 'not now');
    await until(() => h!.agent.runs.get(runId)!.status === 'ok', 5000, 'resume');
    expect(order).toEqual([]);
    const results = h.agent.nodes.query(
      "SELECT * FROM nodes WHERE run_id = ? AND kind = 'tool_result' ORDER BY id",
      runId,
    );
    expect(results[0]!.content).toBe('user rejected: not now');
    expect(results[1]!.content).toMatch(/^Not executed: an earlier call in the same step \(test_pay\) was rejected/);
    // the next request is well-formed: both calls have results
    const roles = (h.mock.requests.at(-1)!.body as unknown as Body).messages.map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'tool']);
  });

  it('resumes a run whose approval was decided before it finished parking', async () => {
    const order: string[] = [];
    const notes: NotificationDraft[] = [];
    let agent: Harness['agent'] | undefined;
    h = await harness({
      scenarios: batchScenarios,
      settings: { global_permission: 'read_write' },
      notifier: {
        async notify(n) {
          notes.push(n);
          // The user taps "approve" on the notification right away, while the batch still runs.
          const id = n.tag?.replace('approval:', '');
          if (id) agent!.decideApproval(id, 'approve');
        },
      },
    });
    agent = h.agent;
    h.agent.registerProvider(provider('test', [payTool(order), receiptTool(order)]));
    const { runId } = await h.agent.send(MAIN, { text: 'pay the invoice' });
    await until(() => h!.agent.runs.get(runId)!.status === 'ok', 5000, 'run resumes on its own');
    expect(order).toEqual(['pay', 'receipt']);
    expect(h.agent.approvals.forRun(runId, 'pending')).toHaveLength(0);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.link).toMatch(/^\/convo\?thread=0&node=\d+$/);
  });

  it('resumes parked runs without pending approvals at boot', async () => {
    const order: string[] = [];
    h = await harness({ scenarios: batchScenarios, settings: { global_permission: 'read_write' } });
    h.agent.registerProvider(provider('test', [payTool(order), receiptTool(order)]));
    const { runId } = await h.agent.send(MAIN, { text: 'pay the invoice' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    const a = h.agent.approvals.forRun(runId)[0]!;
    // decided behind the manager's back (as if the process died before resuming)
    h.agent.approvals.decide(a.id, 'approve');
    expect(h.agent.runs.get(runId)!.status).toBe('interaction_required');
    h.agent.manager.recover();
    await until(() => h!.agent.runs.get(runId)!.status === 'ok', 5000, 'resumed at boot');
    expect(order).toEqual(['pay', 'receipt']);
  });
});

describe('abort', () => {
  it('interrupt ends a run even when a tool ignores the abort signal', async () => {
    let started = false;
    const t: Tool = {
      name: 'test_stuck',
      description: 'Never returns',
      inputSchema: schema(),
      annotations: { readOnlyHint: true },
      execute: () => {
        started = true;
        return new Promise(() => {});
      },
    };
    h = await harness({
      scenarios: [
        {
          name: 'stuck',
          match: { last_user_regex: 'stuck' },
          steps: [{ tool_call: { name: 'test_stuck', args: {} } }],
        },
      ],
    });
    h.agent.registerProvider(provider('test', [t]));
    const { runId } = await h.agent.send(MAIN, { text: 'get stuck' });
    await until(() => started, 3000, 'tool start');
    h.agent.interrupt(MAIN);
    const out = await h.agent.waitRun(runId, { timeoutMs: 2000 });
    expect(out.run.status).toBe('interrupted');
    expect(h.agent.threads.require(MAIN).running).toBe(false);
    const result = out.nodes.find((n) => n.kind === 'tool_result')!;
    expect(result.content).toMatch(/Tool aborted/);
  });

  it('untilAborted settles on abort and passes results through', async () => {
    const ac = new AbortController();
    const never = untilAborted(new Promise(() => {}), ac.signal);
    ac.abort(new Error('stop'));
    await expect(never).rejects.toThrow('Tool aborted: stop');
    await expect(untilAborted(Promise.resolve(3), new AbortController().signal)).resolves.toBe(3);
  });
});

describe('token estimate', () => {
  it('counts CJK and other non-Latin text at their real rate, not as four characters per token', () => {
    expect(estimateTokens('lorem ipsum dolor sit amet')).toBe(7);
    // One token per ideograph, kana or Hangul syllable: 131K of them fill a slot, not 524K.
    expect(estimateTokens('今天的会议改到下午三点'.repeat(100))).toBe(1100);
    expect(estimateTokens('こんにちは、世界'.repeat(10))).toBe(80);
    expect(estimateTokens('안녕하세요'.repeat(10))).toBe(50);
    // Other scripts: about two characters per token.
    expect(estimateTokens('Привет'.repeat(10))).toBe(30);
    expect(estimateTokens('')).toBe(0);
  });
});

describe('compaction rescue', () => {
  const long = (i: number) => `Message number ${i}: ${'lorem ipsum dolor sit amet '.repeat(12)}`;

  // The test system prompt and JSON toolset alone are ~3.1K tokens; 24 long nodes add ~2.2K.
  it('compacts before the run when the context is over the request limit', async () => {
    h = await harness({
      limits: {
        compactionTriggerTokens: 4000,
        compactionChunkTokens: 500,
        summaryRecompactTokens: 100_000,
        contextLimitTokens: 4400,
      },
    });
    // Context grew between runs (e.g. ingest, appended nodes): far above the request limit.
    for (let i = 0; i < 12; i++) {
      h.agent.appendNode(MAIN, { role: 'user', kind: 'message', content: long(i) });
      h.agent.appendNode(MAIN, { role: 'assistant', kind: 'message', content: `Echo: ${long(i)}` });
    }
    expect(h.agent.assembler.activeTokens(h.agent.threads.require(MAIN))).toBeGreaterThan(4400);
    const { runId } = await h.agent.send(MAIN, { text: 'and now?' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 10_000 });
    expect(out.run.status).toBe('ok');
    const summaries = h.agent.nodes.query("SELECT * FROM nodes WHERE thread_id = 0 AND kind = 'summary'");
    expect(summaries.length).toBeGreaterThanOrEqual(2);
    expect(h.agent.assembler.activeTokens(h.agent.threads.require(MAIN))).toBeLessThan(4400);
  });

  it('fails an oversized step with a clear error and queues compaction after any terminal status', async () => {
    h = await harness({
      limits: { compactionTriggerTokens: 900, compactionChunkTokens: 500, contextLimitTokens: 1200 },
    });
    const { runId } = await h.agent.send(MAIN, { text: 'x'.repeat(6000) });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('error');
    expect(out.run.error).toMatch(/too long for the model/);
    expect(h.agent.runs.stepCount(runId)).toBe(0);
    expect(h.jobs.list({ type: 'agent.compact' })).toHaveLength(1);
  });

  it('scales the compaction budgets with a smaller engine context', async () => {
    h = await harness();
    expect(h.agent.compactor.triggerTokens).toBe(96_000);
    await h.close();
    // The context the installer falls back to on machines short of KV memory: 98,304 per slot.
    h = await harness({ config: { engines: { ctx_total: 393_216, parallel: 4 } } });
    expect(h.agent.compactor.triggerTokens).toBeLessThan(393_216 / 4 - 8192);
  });

  it('compacts a thread that outgrew a small slot instead of failing every run on it', async () => {
    // 12K per slot → the request limit is 8,192 tokens, far below the default 96K trigger.
    h = await harness({ config: { engines: { ctx_total: 48_000, parallel: 4 } } });
    for (let i = 0; i < 40; i++) {
      h.agent.appendNode(MAIN, { role: 'user', kind: 'message', content: long(i) });
      h.agent.appendNode(MAIN, { role: 'assistant', kind: 'message', content: `Echo: ${long(i)}` });
    }
    expect(h.agent.assembler.activeTokens(h.agent.threads.require(MAIN))).toBeGreaterThan(8192);
    const { runId } = await h.agent.send(MAIN, { text: 'and now?' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 10_000 });
    expect(out.run.error).toBeNull();
    expect(out.run.status).toBe('ok');
    expect(h.agent.assembler.activeTokens(h.agent.threads.require(MAIN))).toBeLessThan(8192);
  });

  it('the compaction job keeps compacting until the thread is below the trigger', async () => {
    h = await harness({
      recover: false,
      limits: { compactionTriggerTokens: 4300, compactionChunkTokens: 400, summaryRecompactTokens: 100_000 },
    });
    for (let i = 0; i < 12; i++) {
      h.agent.appendNode(MAIN, { role: 'user', kind: 'message', content: long(i) });
      h.agent.appendNode(MAIN, { role: 'assistant', kind: 'message', content: `Echo: ${long(i)}` });
    }
    h.jobs.enqueue('agent.compact', { thread_id: MAIN });
    await h.jobs.drain();
    const summaries = h.agent.nodes.query("SELECT * FROM nodes WHERE thread_id = 0 AND kind = 'summary'");
    expect(summaries.length).toBeGreaterThanOrEqual(3);
    expect(h.agent.compactor.needs(h.agent.threads.require(MAIN))).toBe(false);
    // Main is warmed once, under one fixed save name
    expect(h.agent.threads.state(MAIN).slot_restore).toBe('main-compacted');
    expect(h.mock.requests.filter((r) => r.body.max_tokens === 1)).toHaveLength(1);
  });
});

describe('shutdown', () => {
  const stuck = (onStart: () => void): Tool => ({
    name: 'test_stuck',
    description: 'Never returns',
    inputSchema: schema(),
    annotations: { readOnlyHint: true },
    execute: () => {
      onStart();
      return new Promise(() => {});
    },
  });
  const stuckScenario = {
    name: 'stuck',
    match: { last_user_regex: 'stuck' },
    steps: [{ tool_call: { name: 'test_stuck', args: {} } }],
  };

  it('ends a run cut off by a clean stop like a crash would: fence-lost, with one retry queued', async () => {
    let started = false;
    h = await harness({ scenarios: [stuckScenario] });
    h.agent.registerProvider(provider('test', [stuck(() => (started = true))]));
    const { runId } = await h.agent.send(MAIN, { text: 'get stuck' });
    await until(() => started, 3000, 'tool start');
    await h.agent.stop();
    const run = h.agent.runs.get(runId)!;
    expect(run.status).toBe('fence_lost');
    expect(run.error).toMatch(/shut down/);
    const queued = h.agent.runs.byThread(MAIN, ['queued']);
    expect(queued).toHaveLength(1);
    expect(h.agent.runs.retryOf(queued[0]!.id)).toBe(runId);
  });

  it('leaves a run that was still waiting for its slot queued for the next start', async () => {
    let started = false;
    h = await harness({ scenarios: [stuckScenario] });
    h.agent.registerProvider(provider('test', [stuck(() => (started = true))]));
    const a = h.agent.createThread({ kind: 'side', title: 'A' });
    const b = h.agent.createThread({ kind: 'side', title: 'B' });
    await h.agent.send(a.id, { text: 'get stuck' });
    await until(() => started, 3000, 'tool start');
    // Side chats share one slot: B waits behind A.
    const waiting = await h.agent.send(b.id, { text: 'hello' });
    await new Promise((r) => setTimeout(r, 50));
    expect(h.agent.runs.get(waiting.runId)!.status).toBe('queued');
    await h.agent.stop();
    expect(h.agent.runs.get(waiting.runId)!.status).toBe('queued');
  });
});

describe('calls in flight when the process stops', () => {
  it('marks a call started once its tool runs', async () => {
    let started = false;
    h = await harness({
      scenarios: [
        {
          name: 'stuck',
          match: { last_user_regex: 'stuck' },
          steps: [{ tool_call: { name: 'test_stuck', args: {} } }],
        },
      ],
    });
    h.agent.registerProvider(
      provider('test', [
        {
          name: 'test_stuck',
          description: 'Never returns',
          inputSchema: schema(),
          annotations: { readOnlyHint: true },
          execute: () => {
            started = true;
            return new Promise(() => {});
          },
        },
      ]),
    );
    const { runId } = await h.agent.send(MAIN, { text: 'get stuck' });
    await until(() => started, 3000, 'tool start');
    const call = h.agent.nodes.query("SELECT * FROM nodes WHERE run_id = ? AND kind = 'tool_call'", runId)[0]!;
    expect(call.data?.started).toBe(true);
  });

  it('tells the retry that a started call may have taken effect, and that an unstarted one did not run', async () => {
    h = await harness({ recover: false });
    // A retry of an earlier run, so recover() queues no further run and the store can be read as is.
    const orig = h.agent.runs.create({ id: 'orig-run', threadId: MAIN, trigger: 'user' });
    h.agent.runs.update(orig.id, { status: 'fence_lost' });
    const run = h.agent.runs.create({ id: 'crashed-run', threadId: MAIN, trigger: 'user' });
    h.agent.runs.linkRetry(run.id, orig.id);
    h.agent.runs.update(run.id, { status: 'running' });
    const call = (id: string, name: string, data: Record<string, unknown>) =>
      h!.agent.nodes.insert(MAIN, {
        role: 'assistant',
        kind: 'tool_call',
        content: '{}',
        data: { tool_call_id: id, name, step: 0, ...data },
        run_id: run.id,
      });
    call('c-sent', 'send_email', { started: true });
    call('c-next', 'archive_email', {});
    h.agent.manager.recover();
    const results = h.agent.nodes.query("SELECT * FROM nodes WHERE run_id = ? AND kind = 'tool_result'", run.id);
    const of = (id: string) => results.find((r) => r.data?.tool_call_id === id)!.content;
    expect(of('c-sent')).toMatch(/had started and may have taken effect/);
    expect(of('c-sent')).not.toMatch(/Not executed/);
    expect(of('c-next')).toBe('Not executed: the assistant restarted.');
  });
});

describe('fence-lost retry', () => {
  it('waits for the engine to be healthy before retrying', async () => {
    const state = { healthy: true, checks: 0 };
    h = await harness({
      wrapChat: (c) =>
        new Proxy(c, {
          get(t, p) {
            if (p === 'health') {
              return async () => {
                state.checks++;
                return { status: state.healthy ? 'ok' : 'loading', checked_at: 0 };
              };
            }
            const v = Reflect.get(t, p) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
          },
        }) as ChatEngine,
    });
    state.healthy = false;
    h.mock.injectFault('disconnect@2', 1, '/v1/chat');
    const { runId } = await h.agent.send(MAIN, { text: 'are we there yet' });
    await until(() => h!.agent.runs.get(runId)!.status === 'fence_lost', 5000, 'fence lost');
    await until(() => state.checks >= 1, 3000, 'health check');
    const retryId = h.agent.runs.retriedBy(runId)!;
    expect(h.agent.runs.get(retryId)!.status).toBe('queued');
    h.clock.advance(1000);
    await until(() => state.checks >= 2, 3000, 'second health check');
    expect(h.agent.runs.get(retryId)!.status).toBe('queued');
    state.healthy = true;
    h.clock.advance(2000);
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.id).toBe(retryId);
    expect(out.run.status).toBe('ok');
  });
});

describe('reviewer slot lease', () => {
  const verdictChat = (log: string[]) =>
    ({
      async complete() {
        log.push('review');
        return { text: '{"verdict":"allow","reason":"fine"}', json: { verdict: 'allow', reason: 'fine' } };
      },
    }) as unknown as ChatEngine;

  it('takes slot 3 at the run priority, preempting background work, and reuses a lease its run holds', async () => {
    const log: string[] = [];
    const slots = new SlotManager({} as ChatEngine, nullLogger);
    const reviewer = createReviewer({
      chat: verdictChat(log),
      nodes: { query: () => [] } as never,
      clock: { now: () => 0 } as never,
      log: nullLogger,
      slots,
      prompt: 'review',
    });
    const call = { callId: 'c', name: 'x.y.send', args: {}, annotations: {} };
    let preempted = false;
    const worker = await slots.acquire(3, {
      priority: 20,
      preemptible: true,
      owner: 'dream-run',
      preempt: () => {
        preempted = true;
        log.push('preempted');
        worker.release();
      },
    });
    const ctx = {
      runId: 'user-run',
      threadId: 0,
      trigger: 'user' as const,
      signal: new AbortController().signal,
      progress: () => {},
    };
    await expect(reviewer.review(call, ctx)).resolves.toMatchObject({ verdict: 'allow' });
    expect(preempted).toBe(true);
    expect(log).toEqual(['preempted', 'review']);
    expect(slots.busy(3)).toBe(false);
    // an automation run on slot 3 reviews under its own lease (no deadlock)
    const own = await slots.acquire(3, { priority: 50, preemptible: false, owner: 'auto-run' });
    await expect(reviewer.review(call, { ...ctx, runId: 'auto-run', trigger: 'schedule' })).resolves.toMatchObject({
      verdict: 'allow',
    });
    expect(slots.heldBy(3)).toBe('auto-run');
    own.release();
  });
});

describe('side threads', () => {
  it('seed the branch-point message into the new thread', async () => {
    h = await harness();
    const a = await h.agent.send(MAIN, { text: 'plan the trip to Porto in May' });
    await h.agent.waitRun(a.runId, { timeoutMs: 5000 });
    const answer = h.agent.nodes.query(
      "SELECT * FROM nodes WHERE thread_id = 0 AND role = 'assistant' AND kind = 'message' ORDER BY id DESC LIMIT 1",
    )[0]!;
    const side = h.agent.createSide({ parent_node_id: answer.id });
    const b = await h.agent.send(side.id, { text: 'what about hotels?' });
    await h.agent.waitRun(b.runId, { timeoutMs: 5000 });
    const msgs = (h.mock.requests.at(-1)!.body as unknown as Body).messages;
    expect(msgs.map((m) => m.role)).toEqual(['system', 'user', 'user']);
    const ctx = String(msgs[1]!.content);
    expect(ctx).toContain('purpose="branch"');
    expect(ctx).toContain(`[n:${answer.id}]`);
    expect(ctx).toContain('Echo: plan the trip to Porto in May');
    expect(ctx).toContain('User: plan the trip to Porto in May');
  });
});

describe('recall citations (C6)', () => {
  const item = (id: string, text: string): RetrievedItem => ({
    owner: { type: 'memory', id },
    chunk_id: 1,
    text,
    score: 1,
    occurred_at: null,
    citation: { owner_type: 'memory', owner_id: id, quote: text },
  });

  function memory(items: RetrievedItem[]): MemoryApi {
    const text = items.map((i) => `- [m:${i.owner.id}] ${i.text}`).join('\n');
    return {
      async recallFor() {
        return {
          memories: items,
          history: [],
          tokens: estimateTokens(text),
          text,
          memory_ids: items.map((i) => i.owner.id),
        };
      },
      insightsAsOf: () => [],
      profile: () => [],
      customInstructions: () => '',
      insightChanges: () => [],
      markDreamed: () => {},
    };
  }

  it('attaches the recalled sources the answer used to the assistant node', async () => {
    h = await harness({
      scenarios: [
        {
          name: 'donna',
          match: { last_user_regex: 'Donna' },
          steps: [{ text: "Donna's birthday party is on May 3, at the lake house." }],
        },
      ],
      memory: memory([
        item('mem-donna', "Donna's birthday party is at the lake house on May 3"),
        item('mem-other', 'The user prefers window seats on long flights'),
      ]),
    });
    const { runId } = await h.agent.send(MAIN, { text: "when is Donna's birthday party at the lake house?" });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    const answer = out.nodes.find((n) => n.role === 'assistant' && n.kind === 'message')!;
    const citations = answer.data?.citations as { owner_id: string }[];
    expect(citations.map((c) => c.owner_id)).toEqual(['mem-donna']);
  });

  it('prefers explicit anchors', () => {
    const sources = [
      {
        owner_type: 'memory',
        owner_id: 'a1',
        text: 'alpha bravo charlie delta',
        citation: { owner_type: 'memory', owner_id: 'a1' },
      },
      {
        owner_type: 'node',
        owner_id: '42',
        text: 'echo foxtrot golf hotel',
        citation: { owner_type: 'node', owner_id: '42' },
      },
    ];
    expect(usedRecallCitations(sources, 'As noted [n:42], alpha bravo charlie delta.').map((c) => c.owner_id)).toEqual([
      '42',
    ]);
    expect(usedRecallCitations(sources, 'nothing related').map((c) => c.owner_id)).toEqual([]);
  });
});

describe('link previews (C6, C14)', () => {
  it('unfurls URLs of stored messages through web_fetch, and not in air-gap mode', async () => {
    const fetched: string[] = [];
    const webFetch: Tool = {
      name: 'web_fetch',
      description: 'Fetch a web page',
      inputSchema: schema({ url: { type: 'string' } }, ['url']),
      annotations: { readOnlyHint: true },
      async execute(args) {
        const url = (args as { url: string }).url;
        fetched.push(url);
        return {
          content: '# Example Domain\n\nThis domain is for use in illustrative examples in documents and more.',
          data: { url, og: { 'og:title': 'Example', 'og:image': '/logo.png', 'og:site_name': 'Example Inc' } },
        };
      },
    };
    h = await harness();
    h.agent.registerProvider(provider('web', [webFetch]));
    const { nodeId, runId } = await h.agent.send(MAIN, { text: 'look at https://example.com/a. nice?' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    await until(() => Boolean(h!.agent.nodes.get(nodeId)!.data?.link_previews), 3000, 'preview');
    expect(h.agent.nodes.get(nodeId)!.data?.link_previews).toEqual([
      {
        url: 'https://example.com/a',
        title: 'Example',
        description: 'This domain is for use in illustrative examples in documents and more.',
        image_url: 'https://example.com/logo.png',
        site_name: 'Example Inc',
      },
    ]);
    expect(h.events.some((e) => e.type === 'node.updated' && e.payload.node.id === nodeId)).toBe(true);
    // the reply echoes the URL: cached, no second fetch, preview on the assistant node too
    await until(
      () =>
        h!.agent.nodes
          .query("SELECT * FROM nodes WHERE run_id = ? AND role = 'assistant' AND kind = 'message'", runId)
          .some((n) => Boolean(n.data?.link_previews)),
      3000,
      'assistant preview',
    );
    expect(fetched).toEqual(['https://example.com/a']);
    h.settings.set('airgap', true);
    const b = await h.agent.send(MAIN, { text: 'and https://example.org/b' });
    await h.agent.waitRun(b.runId, { timeoutMs: 5000 });
    expect(fetched).toEqual(['https://example.com/a']);
  });

  it('extracts URLs and reads previews from plain fetch text', () => {
    expect(extractUrls('see (https://a.example/x_(y)) and https://b.example/z, then https://a.example/x_(y)')).toEqual([
      'https://a.example/x_(y)',
      'https://b.example/z',
    ]);
    expect(extractUrls('[docs](https://c.example/d) ftp://nope')).toEqual(['https://c.example/d']);
    expect(
      previewFromFetch('https://www.d.example/p', {
        content:
          'Title: A page\nURL: https://www.d.example/p\n\nA long enough first paragraph describing the page content.',
      }),
    ).toEqual({
      url: 'https://www.d.example/p',
      title: 'A page',
      description: 'A long enough first paragraph describing the page content.',
      site_name: 'd.example',
    });
    expect(previewFromFetch('https://e.example', { content: 'blocked', isError: true })).toBeNull();
  });
});

describe('malformed tool arguments', () => {
  it('replays a call with unparseable arguments as {} so later requests stay valid', async () => {
    const t: Tool = {
      name: 'test_echo',
      description: 'echo',
      inputSchema: schema({ v: { type: 'string' } }),
      annotations: { readOnlyHint: true },
      execute: async () => ({ content: 'ok' }),
    };
    h = await harness({
      scenarios: [
        {
          name: 'bad',
          match: { last_user_regex: 'broken', has_tool_result: false },
          steps: [{ tool_call: { name: 'test_echo', args: '{"v": "unterminated' } }],
        },
        { name: 'after', match: { last_user_regex: 'broken', has_tool_result: true }, steps: [{ text: 'handled' }] },
      ],
    });
    h.agent.registerProvider(provider('test', [t]));
    const { runId } = await h.agent.send(MAIN, { text: 'broken call' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    const assistant = (h.mock.requests.at(-1)!.body as unknown as Body).messages.find(
      (m) => m.role === 'assistant',
    ) as {
      tool_calls?: { function: { arguments: string } }[];
    };
    expect(assistant.tool_calls?.[0]?.function.arguments).toBe('{}');
  });
});
