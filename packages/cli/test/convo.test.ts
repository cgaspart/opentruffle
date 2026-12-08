import type { ServerResponse } from 'node:http';
import type { Node } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConvoResult } from '../src/commands/convo.js';
import { EXIT } from '../src/exit.js';
import {
  type FakeCore,
  type Handler,
  node,
  ot,
  runStatus,
  sseFrame,
  startFakeCore,
  type TestEnv,
  testEnv,
} from './helpers.js';

let core: FakeCore | undefined;
let t: TestEnv | undefined;
afterEach(async () => {
  await core?.close();
  t?.cleanup();
  core = undefined;
  t = undefined;
});

const approval = {
  id: 'ap-1',
  run_id: 'run-1',
  thread_id: 0,
  node_id: null,
  card_id: null,
  tool: 'gmail.send',
  args: { to: 'sam@example.com' },
  connection_id: null,
  reason: 'sends an email',
  reviewer_verdict: null,
  state: 'pending' as const,
  created_at: 1,
  decided_at: null,
};

/** A core that accepts the message and streams the given events for run-1. */
async function setup(o: {
  events?: { event: string; data: unknown; id?: string }[] | ((res: ServerResponse) => void | Promise<void>);
  nodes?: Node[];
  extra?: Partial<Record<string, Handler>>;
  env?: Record<string, string>;
}) {
  const userNode = node({ role: 'user', kind: 'message', content: 'hi', id: 50 });
  core = await startFakeCore({
    handlers: {
      'POST /threads/:id/messages': () => ({ status: 202, json: { node_id: 50, run_id: 'run-1' } }),
      'GET /runs/:id/events': () => ({ sse: o.events ?? [] }),
      'GET /threads/:id/nodes': () => ({ json: { nodes: [userNode, ...(o.nodes ?? [])], has_more: false } }),
      'POST /threads/:id/interrupt': () => ({ json: { ok: true } }),
      ...o.extra,
    },
  });
  t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key', ...o.env } });
  return { core, t };
}

describe('ot convo --json', () => {
  it('exits 0 with the answer, tool calls and citations', async () => {
    const answer = node({
      role: 'assistant',
      kind: 'message',
      content: 'Hello there.',
      data: { citations: [{ n: 1, title: 'x', url: 'https://example.com' }] },
    });
    const call = node({
      role: 'assistant',
      kind: 'tool_call',
      data: { tool_call_id: 'c1', name: 'web.search', args: { q: 'x' } },
    });
    const result = node({ role: 'tool', kind: 'tool_result', content: 'found', data: { tool_call_id: 'c1' } });
    const { t } = await setup({
      events: [runStatus('running'), { event: 'node.created', data: { node: call } }, runStatus('ok')],
      nodes: [call, result, answer],
    });
    const r = await ot(t, 'convo', '--json', 'hello');
    expect(r.code).toBe(EXIT.ok);
    const doc = r.json<ConvoResult>();
    expect(doc).toMatchObject({
      ok: true,
      status: 'ok',
      exit_code: 0,
      thread_id: 0,
      run_id: 'run-1',
      node_id: 50,
      text: 'Hello there.',
      answer_node_id: answer.id,
      error: null,
    });
    expect(doc.tool_calls).toEqual([
      { id: 'c1', name: 'web.search', args: { q: 'x' }, result: 'found', is_error: false },
    ]);
    expect(doc.citations).toHaveLength(1);
    expect(doc).not.toHaveProperty('thinking');
    const sent = core!.callsTo('POST /threads/:id/messages')[0]!;
    expect(sent.body).toMatchObject({ text: 'hello', mode: 'send' });
    expect(sent.params.id).toBe('0');
  });

  it('reads the message from stdin and honours --thread', async () => {
    const { t } = await setup({ events: [runStatus('ok', { thread_id: 7 })] });
    t.deps.io = { ...t.io, readStdin: async () => 'from stdin\n' };
    const r = await ot(t, 'convo', 'send', '--thread', '7', '--json');
    expect(r.code).toBe(0);
    expect(core!.callsTo('POST /threads/:id/messages')[0]!.body).toMatchObject({ text: 'from stdin' });
    expect(core!.callsTo('POST /threads/:id/messages')[0]!.params.id).toBe('7');
  });

  it('exits 1 when the run ends in error', async () => {
    const { t } = await setup({ events: [runStatus('error', { error: 'engine crashed' })] });
    const r = await ot(t, 'convo', '--json', 'hello');
    expect(r.code).toBe(EXIT.error);
    expect(r.json()).toMatchObject({ ok: false, status: 'error', exit_code: 1, error: 'engine crashed' });
  });

  it('exits 75 with the pending approvals when the run waits for one', async () => {
    const { t } = await setup({
      events: [{ event: 'approval.created', data: { approval } }, runStatus('interaction_required')],
    });
    const r = await ot(t, 'convo', '--json', 'email sam');
    expect(r.code).toBe(EXIT.tempfail);
    const doc = r.json<ConvoResult>();
    expect(doc.status).toBe('interaction_required');
    expect(doc.approvals).toEqual([
      { id: 'ap-1', tool: 'gmail.send', args: { to: 'sam@example.com' }, reason: 'sends an email', state: 'pending' },
    ]);
  });

  it('exits 124 when --timeout elapses, and interrupts with --interrupt-on-timeout', async () => {
    let streams = 0;
    const { t, core } = await setup({
      events: async (res) => {
        streams++;
        res.write(sseFrame(runStatus('running')));
        if (streams > 1) {
          // After the interrupt the run settles.
          res.end(sseFrame(runStatus('interrupted')));
        }
        // The first stream never ends.
      },
    });
    const r = await ot(t, 'convo', '--json', '--timeout', '1', '--interrupt-on-timeout', 'slow');
    expect(r.code).toBe(EXIT.timeout);
    expect(r.json()).toMatchObject({ ok: false, status: 'timeout', exit_code: 124 });
    expect(core.callsTo('POST /threads/:id/interrupt')).toHaveLength(1);
  });

  it('exits 130 when the run was interrupted', async () => {
    const { t } = await setup({ events: [runStatus('interrupted')] });
    const r = await ot(t, 'convo', '--json', 'hello');
    expect(r.code).toBe(EXIT.interrupted);
    expect(r.json()).toMatchObject({ status: 'interrupted', exit_code: 130 });
  });

  it('exits 130 on Ctrl-C and interrupts the run on the box', async () => {
    let streams = 0;
    const { t, core } = await setup({
      events: async (res) => {
        streams++;
        res.write(sseFrame(runStatus('running')));
        if (streams > 1) res.end(sseFrame(runStatus('interrupted')));
      },
    });
    const pending = ot(t, 'convo', '--json', 'hello');
    await new Promise((r) => setTimeout(r, 150));
    expect(t.deps.interrupts.fire()).toBe(true);
    const r = await pending;
    expect(r.code).toBe(EXIT.interrupted);
    expect(r.json()).toMatchObject({ status: 'interrupted', exit_code: 130 });
    expect(core.callsTo('POST /threads/:id/interrupt')).toHaveLength(1);
  });

  it('exits 3 without credentials or with a rejected key', async () => {
    const { t } = await setup({ env: { OT_API_KEY: 'wrong' } });
    const r = await ot(t, 'convo', '--json', 'hello');
    expect(r.code).toBe(EXIT.auth);
    expect(r.json()).toMatchObject({ ok: false, exit_code: 3, error: { status: 401, code: 'unauthorized' } });

    const t2 = testEnv({ env: { OT_URL: core!.url } });
    const r2 = await ot(t2, 'convo', 'hello');
    expect(r2.code).toBe(EXIT.auth);
    expect(r2.err).toMatch(/ot login/);
    t2.cleanup();
  });

  it('exits 2 on usage errors', async () => {
    const { t } = await setup({});
    expect((await ot(t, 'convo', '--json')).code).toBe(EXIT.usage);
    expect((await ot(t, 'convo', '--bogus', 'x')).code).toBe(EXIT.usage);
    expect((await ot(t, 'convo', '--thread', 'nope', 'x')).code).toBe(EXIT.usage);
    expect((await ot(t, 'nonsense')).code).toBe(EXIT.usage);
  });

  it('exits 75 when the box is unreachable', async () => {
    t = testEnv({ env: { OT_URL: 'http://127.0.0.1:1', OT_API_KEY: 'k' } });
    const r = await ot(t, 'convo', '--json', 'hello');
    expect(r.code).toBe(EXIT.tempfail);
    expect(r.json()).toMatchObject({ ok: false, exit_code: 75 });
  });

  it('exits 75 when core answers 503', async () => {
    const { t } = await setup({
      extra: {
        'POST /threads/:id/messages': () => ({
          status: 503,
          json: { error: { code: 'engines_loading', message: 'loading' } },
        }),
      },
    });
    const r = await ot(t, 'convo', '--json', 'hello');
    expect(r.code).toBe(EXIT.tempfail);
    expect(r.json()).toMatchObject({ error: { code: 'engines_loading', status: 503 } });
  });

  it('falls back to polling when the run event route is missing', async () => {
    const answer = node({ role: 'assistant', kind: 'message', content: 'polled answer' });
    const thread = {
      id: 0,
      kind: 'main',
      title: null,
      parent_thread_id: null,
      parent_node_id: null,
      card_id: null,
      hidden: false,
      last_read_node_id: null,
      latest_node_id: answer.id,
      unread_count: 0,
      slot_hint: null,
      running: false,
      created_at: 1,
      updated_at: 1,
    };
    const { t } = await setup({
      nodes: [answer],
      extra: {
        'GET /runs/:id/events': () => ({ status: 404, json: { error: { code: 'not_found', message: 'nope' } } }),
        'GET /threads': () => ({ json: { threads: [thread] } }),
      },
    });
    const r = await ot(t, 'convo', '--json', 'hello');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ status: 'ok', text: 'polled answer' });
  });

  it('streams the answer as text without --json', async () => {
    const answer = node({ role: 'assistant', kind: 'message', content: 'Hi!' });
    const { t } = await setup({
      events: [
        { event: 'node.created', data: { node: { ...answer, content: '', status: 'streaming' } } },
        { event: 'node.delta', data: { node_id: answer.id, run_id: 'run-1', channel: 'text', delta: 'Hi!' } },
        { event: 'node.completed', data: { node: answer } },
        runStatus('ok'),
      ],
      nodes: [answer],
    });
    const r = await ot(t, 'convo', 'hello');
    expect(r.code).toBe(0);
    expect(r.out).toContain('Hi!');
  });
});

describe('ot convo subcommands', () => {
  it('reset --hard needs confirmation, then calls the route', async () => {
    const thread = {
      id: 0,
      kind: 'main',
      title: null,
      parent_thread_id: null,
      parent_node_id: null,
      card_id: null,
      hidden: false,
      last_read_node_id: null,
      latest_node_id: null,
      unread_count: 0,
      slot_hint: null,
      created_at: 1,
      updated_at: 1,
    };
    const { t, core } = await setup({ extra: { 'POST /threads/:id/reset': () => ({ json: { thread } }) } });
    expect((await ot(t, 'convo', 'reset', '--hard')).code).toBe(EXIT.usage);
    expect(core.callsTo('POST /threads/:id/reset')).toHaveLength(0);
    const r = await ot(t, 'convo', 'reset', '--hard', '--yes', '--json');
    expect(r.code).toBe(0);
    expect(core.callsTo('POST /threads/:id/reset')[0]!.body).toEqual({ hard: true });
  });

  it('approvals list shows what waits, filtered by state and thread', async () => {
    const { t, core } = await setup({
      extra: { 'GET /approvals': () => ({ json: { approvals: [approval] } }) },
    });
    const r = await ot(t, 'approvals', 'list');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/ap-1\s+pending\s+gmail\.send/);
    expect(r.out).toContain('sends an email');
    const q = core.callsTo('GET /approvals')[0]!.query;
    expect(q.get('state')).toBe('pending');
    expect(q.get('limit')).toBe('50');

    const j = await ot(t, 'approvals', 'list', '--state', 'all', '--thread', 'main', '--json');
    expect(j.json()).toEqual({ approvals: [approval] });
    const q2 = core.callsTo('GET /approvals')[1]!.query;
    expect(q2.has('state')).toBe(false);
    expect(q2.get('thread_id')).toBe('0');
    expect((await ot(t, 'approvals', 'list', '--state', 'maybe')).code).toBe(EXIT.usage);
  });

  it('approvals approve sends the decision', async () => {
    const { t, core } = await setup({
      extra: {
        'POST /approvals/:id': () => ({ json: { approval: { ...approval, state: 'approved', decided_at: 2 } } }),
      },
    });
    const r = await ot(t, 'approvals', 'approve', 'ap-1', '--note', 'go', '--json');
    expect(r.code).toBe(0);
    expect(core.callsTo('POST /approvals/:id')[0]!.body).toEqual({ decision: 'approve', note: 'go' });
  });
});

const threadRow = (running: boolean) => ({
  id: 0,
  kind: 'main',
  title: null,
  parent_thread_id: null,
  parent_node_id: null,
  card_id: null,
  hidden: false,
  last_read_node_id: null,
  latest_node_id: null,
  unread_count: 0,
  slot_hint: null,
  running,
  created_at: 1,
  updated_at: 1,
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An approval node as the agent stores it: node status ok, the approval state in data. */
function approvalNode(id: string, tool: string, callId: string, state: 'pending' | 'approved' = 'pending') {
  return node({
    role: 'event',
    kind: 'approval',
    content: `${tool}(…) — needs approval`,
    data: { approval_id: id, tool_call_id: callId, tool, state },
    pending_user_response: state === 'pending',
  });
}

/** A run stream that starts with the server's snapshot (no id), then live frames. */
const resumedStream =
  (snapshot: string, ...live: { event: string; data: unknown }[]) =>
  async (res: ServerResponse) => {
    res.write(sseFrame(runStatus(snapshot)));
    await delay(60);
    for (const [i, f] of live.entries()) res.write(sseFrame({ id: String(10 + i), ...f }));
    res.end();
  };

describe('waiting through approvals', () => {
  it('approvals approve --wait ignores the stale interaction_required snapshot', async () => {
    const call = node({
      role: 'assistant',
      kind: 'tool_call',
      data: { tool_call_id: 'c9', name: 'gmail.send', args: { to: 'sam' } },
    });
    const decided = approvalNode('ap-1', 'gmail.send', 'c9', 'approved');
    const answer = node({ role: 'assistant', kind: 'message', content: 'Sent.' });
    const { t } = await setup({
      events: resumedStream('interaction_required', runStatus('running'), runStatus('ok')),
      nodes: [call, decided, answer],
      extra: {
        'POST /approvals/:id': () => ({
          json: { approval: { ...approval, node_id: decided.id, state: 'approved', decided_at: 2 } },
        }),
      },
    });
    const r = await ot(t, 'approvals', 'approve', 'ap-1', '--wait', '--json');
    expect(r.code).toBe(EXIT.ok);
    expect(r.json<ConvoResult>()).toMatchObject({ status: 'ok', text: 'Sent.', approvals: [] });
  });

  it('approvals approve --wait still exits 75 when another approval is pending', async () => {
    const call = node({
      role: 'assistant',
      kind: 'tool_call',
      data: { tool_call_id: 'c10', name: 'calendar.create', args: { title: 'Lunch' } },
    });
    const { t } = await setup({
      events: async (res) => {
        res.write(sseFrame(runStatus('interaction_required')));
        // The stream stays open: the run stays parked.
      },
      nodes: [
        approvalNode('ap-1', 'gmail.send', 'c9', 'approved'),
        call,
        approvalNode('ap-2', 'calendar.create', 'c10'),
      ],
      extra: {
        'POST /approvals/:id': () => ({ json: { approval: { ...approval, state: 'approved', decided_at: 2 } } }),
      },
    });
    const r = await ot(t, 'approvals', 'approve', 'ap-1', '--wait', '--json', '--timeout', '5');
    expect(r.code).toBe(EXIT.tempfail);
    expect(r.json<ConvoResult>().approvals).toEqual([
      { id: 'ap-2', tool: 'calendar.create', args: { title: 'Lunch' }, reason: expect.any(String), state: 'pending' },
    ]);
  });

  it('convo wait keeps waiting while the user decides a pending approval', async () => {
    let decided = false;
    const answer = node({ role: 'assistant', kind: 'message', content: 'Done.' });
    const { t } = await setup({
      events: async (res) => {
        res.write(sseFrame(runStatus('interaction_required')));
        await delay(60);
        decided = true;
        res.write(sseFrame({ id: '11', ...runStatus('running') }));
        res.end(sseFrame({ id: '12', ...runStatus('ok') }));
      },
      extra: {
        'GET /threads/:id/nodes': () => ({
          json: {
            nodes: decided
              ? [approvalNode('ap-1', 'gmail.send', 'c9', 'approved'), answer]
              : [approvalNode('ap-1', 'gmail.send', 'c9')],
            has_more: false,
          },
        }),
      },
    });
    const r = await ot(t, 'convo', 'wait', 'run-1', '--json', '--timeout', '5');
    expect(r.code).toBe(EXIT.ok);
    expect(r.json<ConvoResult>()).toMatchObject({ status: 'ok', text: 'Done.' });
  });

  it('convo wait --return-on-approval reports the parked run with its approval from the nodes', async () => {
    const call = node({
      role: 'assistant',
      kind: 'tool_call',
      data: { tool_call_id: 'c9', name: 'gmail.send', args: { to: 'sam' } },
    });
    const { t } = await setup({
      events: [runStatus('interaction_required')],
      nodes: [call, approvalNode('ap-1', 'gmail.send', 'c9')],
    });
    const r = await ot(t, 'convo', 'wait', 'run-1', '--return-on-approval', '--json');
    expect(r.code).toBe(EXIT.tempfail);
    expect(r.json<ConvoResult>().approvals).toEqual([
      {
        id: 'ap-1',
        tool: 'gmail.send',
        args: { to: 'sam' },
        reason: 'gmail.send(…) — needs approval',
        state: 'pending',
      },
    ]);
  });

  it('fills approvals the stream did not deliver from GET /approvals?run_id=', async () => {
    // No tool_call node: the nodes alone would leave args unknown and the reason generic.
    const { t, core } = await setup({
      events: [runStatus('interaction_required')],
      nodes: [approvalNode('ap-1', 'gmail.send', 'c9')],
      extra: {
        'GET /approvals': (r) => ({
          json: { approvals: r.query.get('run_id') === 'run-1' ? [approval] : [] },
        }),
      },
    });
    const r = await ot(t, 'convo', 'wait', 'run-1', '--return-on-approval', '--json');
    expect(r.code).toBe(EXIT.tempfail);
    expect(r.json<ConvoResult>().approvals).toEqual([
      { id: 'ap-1', tool: 'gmail.send', args: { to: 'sam@example.com' }, reason: 'sends an email', state: 'pending' },
    ]);
    expect(core.callsTo('GET /approvals').every((c) => c.query.get('run_id') === 'run-1')).toBe(true);
  });

  it('detects a parked run from its approval nodes when polling', async () => {
    const { t } = await setup({
      nodes: [approvalNode('ap-1', 'gmail.send', 'c9')],
      extra: {
        'GET /runs/:id/events': () => ({ status: 404, json: { error: { code: 'not_found', message: 'nope' } } }),
        'GET /threads': () => ({ json: { threads: [threadRow(true)] } }),
      },
    });
    const r = await ot(t, 'convo', '--json', '--timeout', '5', 'email sam');
    expect(r.code).toBe(EXIT.tempfail);
    const doc = r.json<ConvoResult>();
    expect(doc.status).toBe('interaction_required');
    expect(doc.approvals.map((a) => [a.id, a.tool])).toEqual([['ap-1', 'gmail.send']]);
  });
});

describe('run results', () => {
  it('uses the tool text when the agent stored data.result null', async () => {
    const call = node({
      role: 'assistant',
      kind: 'tool_call',
      data: { tool_call_id: 'c1', name: 'web.fetch', args: {} },
    });
    const result = node({
      role: 'tool',
      kind: 'tool_result',
      content: 'page text',
      data: { tool_call_id: 'c1', name: 'web.fetch', result: null, is_error: false },
    });
    const structured = node({
      role: 'tool',
      kind: 'tool_result',
      content: '2 events',
      data: { tool_call_id: 'c2', name: 'calendar.list', result: { events: 2 }, is_error: false },
    });
    const { t } = await setup({ events: [runStatus('ok')], nodes: [call, result, structured] });
    const r = await ot(t, 'convo', '--json', 'hello');
    expect(r.json<ConvoResult>().tool_calls.map((c) => c.result)).toEqual(['page text', { events: 2 }]);
  });

  it("follows core's automatic retry of a fence-lost run", async () => {
    const lost = node({ role: 'assistant', kind: 'message', content: '', status: 'fence_lost' });
    const answer = node({ role: 'assistant', kind: 'message', content: 'Retried answer.', run_id: 'run-2' });
    const { t, core } = await setup({
      nodes: [lost, answer],
      extra: {
        'GET /runs/:id/events': (req) => ({
          sse:
            req.params.id === 'run-1'
              ? [runStatus('running'), runStatus('fence_lost', { error: 'engine restarted' })]
              : [runStatus('ok', { run_id: 'run-2' })],
        }),
        'GET /threads': () => ({ json: { threads: [threadRow(true)] } }),
      },
    });
    const r = await ot(t, 'convo', '--json', 'hello');
    expect(r.code).toBe(EXIT.ok);
    expect(r.json<ConvoResult>()).toMatchObject({
      status: 'ok',
      run_id: 'run-2',
      retried_from: ['run-1'],
      text: 'Retried answer.',
    });
    expect(core.callsTo('POST /threads/:id/messages')).toHaveLength(1);
  });

  it('reports fence_lost (exit 1) when core did not retry', async () => {
    const lost = node({ role: 'assistant', kind: 'message', content: '', status: 'fence_lost' });
    const { t } = await setup({
      events: [runStatus('fence_lost', { error: 'engine restarted' })],
      nodes: [lost],
      extra: { 'GET /threads': () => ({ json: { threads: [threadRow(false)] } }) },
    });
    const r = await ot(t, 'convo', '--json', 'hello');
    expect(r.code).toBe(EXIT.error);
    const doc = r.json<ConvoResult>();
    expect(doc).toMatchObject({ status: 'fence_lost', run_id: 'run-1', error: 'engine restarted' });
    expect(doc).not.toHaveProperty('retried_from');
  });
});
