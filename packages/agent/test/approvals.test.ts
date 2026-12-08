import { type NotificationDraft, THREAD_IDS, type Tool } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, harness, provider, schema, until } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MAIN = THREAD_IDS.main;

function payTool(calls: unknown[]): Tool {
  return {
    name: 'test_pay',
    description: 'Pay an invoice',
    inputSchema: schema({ amount: { type: 'number' }, to: { type: 'string' } }, ['amount', 'to']),
    annotations: { payment: true },
    async execute(args) {
      calls.push(args);
      return { content: `paid ${(args as { amount: number }).amount} to ${(args as { to: string }).to}` };
    },
  };
}

const scenarios = [
  {
    name: 'pay',
    match: { last_user_regex: 'invoice', has_tool_result: false },
    steps: [{ tool_call: { name: 'test_pay', args: { amount: 50, to: 'ACME' } } }],
  },
  {
    name: 'paid',
    match: { last_user_regex: 'invoice', has_tool_result: true, last_tool_name: 'test_pay' },
    steps: [{ text: 'Result: {{tool_result}}' }],
  },
];

async function setup() {
  const notes: NotificationDraft[] = [];
  const calls: unknown[] = [];
  h = await harness({
    scenarios,
    settings: { global_permission: 'read_write' },
    notifier: { notify: async (n) => void notes.push(n) },
  });
  h.agent.registerProvider(provider('test', [payTool(calls)]));
  return { notes, calls, h };
}

describe('approvals', () => {
  it('parks the run on a payment, then resumes and executes after approval', async () => {
    const { notes, calls, h } = await setup();
    const { runId } = await h.agent.send(MAIN, { text: 'pay the ACME invoice' });
    const parked = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(parked.run.status).toBe('interaction_required');
    expect(calls).toHaveLength(0);
    const approvals = h.agent.approvals.forRun(runId);
    expect(approvals).toHaveLength(1);
    const a = approvals[0]!;
    expect(a).toMatchObject({ state: 'pending', tool: 'test_pay', args: { amount: 50, to: 'ACME' }, thread_id: MAIN });
    expect(a.reason).toMatch(/payment/);
    const node = h.agent.nodes.get(a.node_id!)!;
    expect(node).toMatchObject({ kind: 'approval', role: 'event', pending_user_response: true });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: 'Approval needed', urgency: 'high' });
    expect(h.events.some((e) => e.type === 'approval.created')).toBe(true);
    // The thread counts as running while parked; new messages are deferred.
    expect(h.agent.threads.require(MAIN).running).toBe(true);

    h.agent.decideApproval(a.id, 'approve');
    await until(() => h.agent.runs.get(runId)!.status === 'ok', 5000, 'resume');
    const out = await h.agent.waitRun(runId);
    expect(calls).toEqual([{ amount: 50, to: 'ACME' }]);
    expect(out.finalText).toBe('Result: paid 50 to ACME');
    expect(h.agent.nodes.get(a.node_id!)!.pending_user_response).toBe(false);
    expect(h.agent.nodes.get(a.node_id!)!.data?.state).toBe('approved');
    // Steps continue numbering across the park.
    expect(h.agent.runs.stepCount(runId)).toBe(2);
    const audit = h.db
      .prepare<{ action: string }>('SELECT action FROM audit_log ORDER BY id')
      .all()
      .map((r) => r.action);
    expect(audit).toEqual(['tool.permission', 'approval.approve', 'tool.approved']);
  });

  it('returns "user rejected: <note>" to the model on rejection', async () => {
    const { calls, h } = await setup();
    const { runId } = await h.agent.send(MAIN, { text: 'pay the ACME invoice' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    const a = h.agent.approvals.forRun(runId)[0]!;
    h.agent.decideApproval(a.id, 'reject', 'too expensive');
    await until(() => h.agent.runs.get(runId)!.status === 'ok', 5000, 'resume');
    const out = await h.agent.waitRun(runId);
    expect(calls).toHaveLength(0);
    expect(out.finalText).toBe('Result: user rejected: too expensive');
    const result = out.nodes.find((n) => n.kind === 'tool_result')!;
    expect(result).toMatchObject({ status: 'error', content: 'user rejected: too expensive' });
    expect(() => h.agent.decideApproval(a.id, 'approve')).toThrow(/already rejected/);
  });

  it('defers messages sent while parked and runs them after the decision', async () => {
    const { h } = await setup();
    const { runId } = await h.agent.send(MAIN, { text: 'pay the ACME invoice' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    const later = await h.agent.send(MAIN, { text: 'and thanks' });
    expect(later.runId).not.toBe(runId);
    expect(h.agent.nodes.get(later.nodeId)!.status).toBe('pending');
    const a = h.agent.approvals.forRun(runId)[0]!;
    h.agent.decideApproval(a.id, 'approve');
    const out = await h.agent.waitRun(later.runId, { timeoutMs: 5000 });
    expect(out.finalText).toBe('Echo: and thanks');
    expect(h.agent.runs.get(runId)!.status).toBe('ok');
  });

  it('interrupting a parked run expires its approval and closes the call', async () => {
    const { calls, h } = await setup();
    const { runId } = await h.agent.send(MAIN, { text: 'pay the ACME invoice' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    h.agent.interrupt(MAIN);
    expect(h.agent.runs.get(runId)!.status).toBe('interrupted');
    const a = h.agent.approvals.forRun(runId)[0]!;
    expect(a.state).toBe('expired');
    expect(h.agent.nodes.get(a.node_id!)!.pending_user_response).toBe(false);
    const result = h.agent.nodes.query("SELECT * FROM nodes WHERE run_id = ? AND kind = 'tool_result'", runId)[0]!;
    expect(result.content).toMatch(/Not executed/);
    expect(calls).toHaveLength(0);
    // The next turn's context is well-formed: the call has its result.
    const next = await h.agent.send(MAIN, { text: 'never mind' });
    const out = await h.agent.waitRun(next.runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    const roles = h.mock.requests.at(-1)!.body.messages.map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
  });

  it('denies writes under read_only with "blocked by permission (read_only)"', async () => {
    const calls: unknown[] = [];
    h = await harness({ scenarios });
    h.agent.registerProvider(provider('test', [payTool(calls)]));
    const { runId } = await h.agent.send(MAIN, { text: 'pay the invoice' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('Result: blocked by permission (read_only)');
    expect(calls).toHaveLength(0);
  });
});

describe('callTool', () => {
  it('executes allowed tools and audits the call', async () => {
    h = await harness();
    const t: Tool = {
      name: 'test_read',
      description: 'read',
      inputSchema: schema({ id: { type: 'string' } }, ['id']),
      annotations: { readOnlyHint: true },
      execute: async (args) => ({ content: `read ${(args as { id: string }).id}` }),
    };
    h.agent.registerProvider(provider('test', [t]));
    const res = await h.agent.callTool(
      'test_read',
      { id: 'x1' },
      { runId: 'sched-1', threadId: MAIN, trigger: 'schedule' },
    );
    expect(res).toEqual({ content: 'read x1' });
    const bad = await h.agent.callTool(
      'test_read',
      { other: 3 },
      { runId: 'sched-1', threadId: MAIN, trigger: 'schedule' },
    );
    expect(bad).toMatchObject({ isError: true });
    const unknown = await h.agent.callTool('no_such', {}, { runId: 'r', threadId: MAIN, trigger: 'card' });
    expect(unknown).toMatchObject({ isError: true });
    const actions = h.db
      .prepare<{ action: string }>('SELECT action FROM audit_log ORDER BY id')
      .all()
      .map((r) => r.action);
    expect(actions).toEqual(['tool.permission', 'tool.call']);
  });

  it('returns an approval for proactive writes and runs the tool once approved', async () => {
    const calls: unknown[] = [];
    h = await harness({ settings: { global_permission: 'read_write' } });
    const t: Tool = {
      name: 'test_post',
      description: 'post',
      inputSchema: schema({ text: { type: 'string' } }, ['text']),
      annotations: { destructiveHint: true },
      execute: async (args) => {
        calls.push(args);
        return { content: 'posted' };
      },
    };
    h.agent.registerProvider(provider('test', [t]));
    const res = await h.agent.callTool(
      'test_post',
      { text: 'hi' },
      { runId: 'sched-2', threadId: MAIN, trigger: 'proactive', cardId: 'card-1' },
    );
    expect('approval' in res).toBe(true);
    if (!('approval' in res)) return;
    expect(res.approval).toMatchObject({ state: 'pending', card_id: 'card-1', thread_id: MAIN, run_id: null });
    expect(calls).toHaveLength(0);
    h.agent.decideApproval(res.approval.id, 'approve');
    await until(() => calls.length === 1, 3000, 'approved call');
    expect(calls).toEqual([{ text: 'hi' }]);
    await until(
      () => h!.agent.nodes.query("SELECT * FROM nodes WHERE thread_id = 0 AND kind = 'action'").length === 1,
      3000,
      'result node',
    );
  });
});
