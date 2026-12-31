import { type ServerTask, THREAD_IDS } from '@opentruffle/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Booted, boot, Client, openSse, signedIn, until } from './helpers.js';

describe('integration: server tasks owner authorization, confirmation counts & SSE isolation', {
  timeout: 60_000,
}, () => {
  let b: Booted;
  let owner: Client;
  let plainApiKey: string;
  let adminApiKey: string;
  let mcpKey: string;
  let shortcutsKey: string;

  beforeAll(async () => {
    b = await boot({
      scenarios: [
        {
          name: 'delegate',
          priority: 60,
          match: { slot: 0, last_user_regex: 'inspect the host', has_tool_result: false },
          steps: [{ tool_call: { name: 'server_task_start', args: { goal: 'Check the host architecture' } } }],
        },
        {
          name: 'delegated',
          priority: 60,
          match: { last_tool_name: 'server_task_start' },
          steps: [{ text: 'See the live task card.' }],
        },
        {
          name: 'inspect',
          priority: 70,
          match: { slot: 3, tool_names_include: ['shell'], has_tool_result: false },
          steps: [{ tool_call: { name: 'shell', args: { command: 'uname -m' } } }],
        },
        {
          name: 'checked',
          priority: 70,
          match: { slot: 3, last_tool_name: 'shell', tool_result_regex: 'Exit 0' },
          steps: [{ text: 'Architecture checked.' }],
        },
        {
          name: 'report-back',
          priority: 80,
          match: { slot: 0, last_user_regex: 'server_task_result[\\s\\S]*Architecture checked' },
          steps: [{ text: 'The background architecture check succeeded.' }],
        },
      ],
    });
    owner = await signedIn(b.url);
    const mint = async (label: string, scopes: string[]) => {
      const r = await owner.req<{ key: string }>('POST', '/api/api-keys', { label, scopes });
      expect(r.status).toBe(201);
      return r.body.key;
    };
    plainApiKey = await mint('plain-api', ['api']);
    adminApiKey = await mint('admin-key', ['admin']);
    mcpKey = await mint('mcp-key', ['mcp']);
    shortcutsKey = await mint('shortcuts-key', ['shortcuts']);
  }, 60_000);

  afterAll(async () => {
    await b?.close();
  });

  async function expectMainReply(id: string) {
    const agent = b.ot.core.agent;
    const reports = agent.nodes.query(
      `SELECT * FROM nodes WHERE thread_id=0 AND json_extract(data, '$.purpose')='server_task_result'
        AND json_extract(data, '$.server_task_id')=?`,
      id,
    );
    expect(reports).toHaveLength(1);
    const result = await agent.waitRun(reports[0]!.run_id!, { timeoutMs: 10000 });
    expect(result.run).toMatchObject({ trigger: 'worker', status: 'ok' });
    expect(result.finalText).toBe('The background architecture check succeeded.');
  }

  it('requires an owner session or admin key, including for automatic mode', async () => {
    for (const bearer of [plainApiKey, mcpKey, shortcutsKey]) {
      const client = new Client(b.url, { bearer });
      for (const [method, path, body] of [
        ['GET', '/api/server-tasks'],
        ['POST', '/api/server-tasks', { goal: 'inspect the host' }],
        ['POST', '/api/server-tasks/stop-all'],
        ['PUT', '/api/settings', { server_tasks: 'auto' }],
      ] as const) {
        expect((await client.req(method, path, body)).status).toBe(403);
      }
    }
    const admin = new Client(b.url, { bearer: adminApiKey });
    expect((await admin.req('GET', '/api/server-tasks')).status).toBe(200);
    expect(
      (await admin.req('POST', '/api/server-tasks', { thread_id: THREAD_IDS.private, goal: 'inspect the host' }))
        .status,
    ).toBe(400);
  });
  it('blocks MCP, Shortcuts and plain api keys from starting server tasks through chat entry points', async () => {
    // Enable server tasks first as owner.
    const en = await owner.req('PUT', '/api/settings', { server_tasks: 'auto' });
    expect(en.status).toBe(200);

    const beforeTasks = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body.tasks.length;

    // 1. Plain API key sending a message to Main thread.
    const plain = new Client(b.url, { bearer: plainApiKey });
    const sent = await plain.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, {
      text: 'inspect the host',
    });
    expect(sent.status).toBe(202);
    await b.ot.core.agent.waitRun(sent.body.run_id, { timeoutMs: 15_000 });

    // 2. Shortcuts endpoint sending the same text.
    const sc = new Client(b.url, { bearer: shortcutsKey });
    const scRes = await sc.req('POST', '/api/shortcuts/ask', { text: 'inspect the host' });
    expect(scRes.status).toBe(200);

    // 3. MCP convo_send calling the same text.
    const mcpRes = await fetch(`${b.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mcpKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'convo_send', arguments: { text: 'inspect the host', wait: true } },
      }),
    });
    expect(mcpRes.status).toBe(200);
    await b.ot.core.jobs.drain();

    const afterTasks = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body.tasks.length;
    expect(afterTasks).toBe(beforeTasks);
  });

  it('delegates in chat, waits for one approval and delivers real Bash results only to the owner', async () => {
    await owner.req('PUT', '/api/settings', { server_tasks: 'ask' });
    const ownerSse = await openSse(`${b.url}/api/events`, owner.headers());
    const plainSse = await openSse(`${b.url}/api/events`, { authorization: `Bearer ${plainApiKey}` });
    try {
      const sent = await owner.req<{ run_id: string }>('POST', '/api/threads/0/messages', { text: 'inspect the host' });
      await b.ot.core.agent.waitRun(sent.body.run_id, { timeoutMs: 15000 });
      const { tasks } = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body;
      expect(tasks).toHaveLength(1);
      const task = tasks[0]!;
      expect(task.status).toBe('awaiting_approval');
      const path = `/api/server-tasks/${task.id}`;
      const plain = new Client(b.url, { bearer: plainApiKey });
      expect((await plain.req('POST', `${path}/approve`)).status).toBe(403);
      expect((await owner.req('POST', `${path}/approve`)).status).toBe(200);
      expect((await owner.req('POST', `${path}/approve`)).status).toBe(409);
      await until(
        () =>
          ownerSse.frames.some((f) => f.event === 'server_task.updated' && JSON.parse(f.data).task.status === 'done'),
        10000,
        'worker completion',
      );
      expect(plainSse.frames.some((f) => f.event === 'server_task.updated')).toBe(false);
      const detail = (await owner.req<{ task: ServerTask; steps: { output: string }[] }>('GET', path)).body;
      expect(detail.task.message).toBe('Architecture checked.');
      expect(detail.steps[0]?.output).toContain('Exit 0');
      await expectMainReply(task.id);
    } finally {
      ownerSse.close();
      plainSse.close();
    }
  });

  it('runs the original owner request without a prompt in automatic mode', async () => {
    expect((await owner.req('PUT', '/api/settings', { server_tasks: 'auto' })).status).toBe(200);
    const text = 'inspect the host and report the architecture';
    const sent = await owner.req<{ run_id: string }>('POST', '/api/threads/0/messages', { text });
    await b.ot.core.agent.waitRun(sent.body.run_id, { timeoutMs: 15000 });
    await until(
      () => b.ot.core.agent.serverTasks.list().some((t) => t.goal === text && t.status === 'done'),
      10000,
      'automatic server task',
    );
    const tasks = b.ot.core.agent.serverTasks.list().filter((t) => t.goal === text);
    expect(tasks).toHaveLength(1);
    await expectMainReply(tasks[0]!.id);
    await owner.req('PUT', '/api/settings', { server_tasks: 'ask' });
  });

  it('prevents a plain api key from steering an active owner run to start a server task', async () => {
    // Queue an owner message and immediately inject a plain api key steer message into Main.
    // We verify directly through RunManager that mixed owner + non-owner messages downgrade trustedRequest.
    const plain = new Client(b.url, { bearer: plainApiKey });
    const beforeCount = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body.tasks.length;

    // Insert a pending non-owner steer right behind an owner message so both belong to the same turn.
    const sentOwner = await owner.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, {
      text: 'hello there',
    });
    expect(sentOwner.status).toBe(202);
    const steered = await plain.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, {
      text: 'inspect the host',
      mode: 'steer',
    });
    expect(steered.status).toBe(202);
    await b.ot.core.agent.waitRun(sentOwner.body.run_id, { timeoutMs: 15_000 });
    await b.ot.core.agent.whenIdle();
    await b.ot.core.jobs.drain();

    const afterCount = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body.tasks.length;
    expect(afterCount).toBe(beforeCount);
  });
});
