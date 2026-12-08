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
