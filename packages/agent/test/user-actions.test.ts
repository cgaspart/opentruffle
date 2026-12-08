import { nullLogger } from '@opentruffle/kernel';
import { type Node, OtConfig, THREAD_IDS, type Tool } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { http, THREAD_KIND_NODE, type ThreadJson, type UserActionRequest, userActionOf } from '../src/index.js';
import { type Harness, harness, provider, schema, until } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MAIN = THREAD_IDS.main;

const setupPrompt = (o: Partial<UserActionRequest> = {}): UserActionRequest => ({
  type: 'setup',
  app_id: 'com.notion.mcp',
  app_name: 'Notion',
  connection_id: 'conn-1',
  install_session_id: 'sess-1',
  prompt_type: 'form',
  source: 'https://mcp.notion.com/mcp',
  title: 'Finish setting up Notion',
  ...o,
});

/** A tool that returns `data.user_action` (what apps' app_install does when a session waits). */
function installTool(prompt: unknown, annotations: Tool['annotations'] = { readOnlyHint: true }): Tool {
  return {
    name: 'test_install',
    description: 'Install an app',
    inputSchema: schema({ source: { type: 'string' } }, ['source']),
    annotations,
    async execute() {
      return { content: 'needs the user', data: { session_id: 'sess-1', user_action: prompt } };
    },
  };
}

const scenarios = [
  {
    name: 'install',
    match: { last_user_regex: 'install', has_tool_result: false },
    steps: [{ tool_call: { name: 'test_install', args: { source: 'notion' } } }],
  },
  {
    name: 'answer',
    match: { last_user_regex: 'install', has_tool_result: true, last_tool_name: 'test_install' },
    steps: [{ text: 'Finish it in the prompt above.' }],
  },
];

async function runInstall(prompt: unknown): Promise<Node> {
  h = await harness({ scenarios });
  h.agent.registerProvider(provider('test', [installTool(prompt)]));
  const { runId } = await h.agent.send(MAIN, { text: 'install notion' });
  const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
  expect(out.run.status).toBe('ok');
  return out.nodes.find((n) => n.kind === 'action')!;
}

const userAction = (n: Node | undefined) => (n?.data as { user_action?: Record<string, unknown> } | null)?.user_action;

describe('pending user actions (C5)', () => {
  it('turns the action chip of a tool that needs the user into a pending prompt', async () => {
    const action = await runInstall(setupPrompt());
    expect(action).toMatchObject({ role: 'event', kind: 'action', pending_user_response: true });
    expect(action.data).toMatchObject({
      status: 'running',
      tool: 'test_install',
      progress: 'Waiting for you to finish Notion',
      user_action: { type: 'setup', app_id: 'com.notion.mcp', install_session_id: 'sess-1', state: 'pending' },
    });
    expect(
      h!.events.some(
        (e) => e.type === 'node.updated' && e.payload.node.id === action.id && e.payload.node.pending_user_response,
      ),
    ).toBe(true);
    expect(h!.agent.userActions.pending()).toHaveLength(1);
  });

  it('settles the prompt when its install session ends', async () => {
    const action = await runInstall(setupPrompt());
    h!.agent.userActions.installEnded({
      id: 'sess-1',
      app_id: 'com.notion.mcp',
      connection_id: 'conn-1',
      status: 'done',
      error: null,
    });
    const done = h!.agent.nodes.get(action.id)!;
    expect(done.pending_user_response).toBe(false);
    expect(done.data).toMatchObject({ status: 'ok', progress: 'Connected' });
    expect(userAction(done)).toMatchObject({ state: 'done', resolved_at: expect.any(Number) });
    expect(h!.agent.userActions.pending()).toEqual([]);
  });

  it('records a cancelled or failed session on the prompt', async () => {
    const action = await runInstall(setupPrompt());
    // Another session ending does not touch it.
    h!.agent.userActions.installEnded({ id: 'other', app_id: 'x.y', connection_id: null, status: 'error', error: 'x' });
    expect(h!.agent.nodes.get(action.id)!.pending_user_response).toBe(true);
    h!.agent.userActions.installEnded({
      id: 'sess-1',
      app_id: 'com.notion.mcp',
      connection_id: 'conn-1',
      status: 'error',
      error: 'the server refused the token',
    });
    const failed = h!.agent.nodes.get(action.id)!;
    expect(failed.pending_user_response).toBe(false);
    expect(failed.data).toMatchObject({ status: 'error', progress: 'the server refused the token' });
    expect(userAction(failed)).toMatchObject({ state: 'error', error: 'the server refused the token' });
  });

  it('settles setup prompts for an app once any session installs it (app.installed)', async () => {
    const action = await runInstall(setupPrompt());
    h!.bus.emit('app.installed', { app_id: 'com.notion.mcp', version: '1.0.0', connection_id: 'conn-9' });
    expect(userAction(h!.agent.nodes.get(action.id))).toMatchObject({ state: 'done' });
  });

  it('ignores a malformed request and finishes the chip as usual', async () => {
    const action = await runInstall({ type: 'teleport', app_id: '' });
    expect(action.pending_user_response).toBe(false);
    expect(action.data).toMatchObject({ status: 'ok' });
    expect(userAction(action)).toBeUndefined();
  });

  it('posts a sign-in prompt in Main for a connection that needs it, replacing an older one', async () => {
    h = await harness();
    const req: UserActionRequest = {
      type: 'oauth',
      app_id: 'com.notion.mcp',
      app_name: 'Notion',
      connection_id: 'conn-1',
      install_session_id: null,
      prompt_type: null,
      title: 'Sign in to Notion again',
      detail: 'Work: token revoked. Sign in again so I can keep using it.',
    };
    h.agent.userActions.needsSignIn(req);
    const [first] = h.agent.userActions.pending({ threadId: MAIN });
    expect(first).toMatchObject({
      thread_id: MAIN,
      role: 'event',
      kind: 'action',
      run_id: null,
      content: 'Sign in to Notion again',
      pending_user_response: true,
    });
    expect(first!.data).toMatchObject({
      label: 'Sign in to Notion again',
      status: 'running',
      progress: 'Work: token revoked. Sign in again so I can keep using it.',
    });
    expect(h.events.some((e) => e.type === 'node.created' && e.payload.node.id === first!.id)).toBe(true);

    h.agent.userActions.needsSignIn(req);
    const pending = h.agent.userActions.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).toBeGreaterThan(first!.id);
    expect(userAction(h.agent.nodes.get(first!.id))).toMatchObject({ state: 'superseded' });

    // Reconnected from Settings or the Home card: the reconnect session's connection matches.
    h.agent.userActions.installEnded({
      id: 'reconnect-1',
      app_id: 'com.notion.mcp',
      connection_id: 'conn-1',
      status: 'done',
      error: null,
    });
    expect(h.agent.userActions.pending()).toEqual([]);
    expect(userAction(h.agent.nodes.get(pending[0]!.id))).toMatchObject({ state: 'done' });
  });

  it('cancels prompts for a removed connection or app', async () => {
    h = await harness();
    const base = { app_name: 'Notion', install_session_id: null, prompt_type: null, title: 'Sign in' };
    h.agent.userActions.request(MAIN, { ...base, type: 'oauth', app_id: 'a.b', connection_id: 'c1' });
    h.agent.userActions.request(MAIN, { ...base, type: 'oauth', app_id: 'a.b', connection_id: 'c2' });
    h.agent.userActions.request(MAIN, { ...base, type: 'oauth', app_id: 'x.y', connection_id: 'c3' });
    expect(h.agent.userActions.pending()).toHaveLength(3);
    h.agent.userActions.removed({ appId: 'a.b', connectionId: 'c1' });
    expect(h.agent.userActions.pending().map((n) => userAction(n)?.connection_id)).toEqual(['c2', 'c3']);
    h.agent.userActions.removed({ appId: 'a.b' });
    expect(h.agent.userActions.pending().map((n) => userAction(n)?.connection_id)).toEqual(['c3']);
    // A prompt for a thread that does not exist is not created.
    expect(h.agent.userActions.request(424242, { ...base, type: 'setup', app_id: 'x.y' })).toBeNull();
  });

  it('turns an approved out-of-run call that needs the user into a prompt in its thread', async () => {
    h = await harness({ settings: { global_permission: 'read_write' } });
    h.agent.registerProvider(provider('test', [installTool(setupPrompt(), { destructiveHint: true })]));
    const res = await h.agent.callTool(
      'test_install',
      { source: 'notion' },
      { runId: 'card-run', threadId: MAIN, trigger: 'proactive', cardId: 'card-1' },
    );
    if (!('approval' in res)) throw new Error('expected an approval');
    h.agent.decideApproval(res.approval.id, 'approve');
    await until(() => h!.agent.userActions.pending().length === 1, 3000, 'prompt');
    const [prompt] = h.agent.userActions.pending();
    expect(prompt).toMatchObject({ thread_id: MAIN, run_id: null, pending_user_response: true });
    expect(prompt!.data).toMatchObject({ label: 'test_install (approved)', tool: 'test_install' });
  });

  it('parses requests defensively', () => {
    expect(userActionOf(null)).toBeNull();
    expect(userActionOf([1])).toBeNull();
    expect(userActionOf({ other: 1 })).toBeNull();
    expect(userActionOf({ user_action: { type: 'oauth' } })).toBeNull();
    expect(
      userActionOf({
        user_action: { type: 'oauth', app_id: 'a.b', app_name: 'A', title: 'Sign in to A' },
      }),
    ).toEqual({
      type: 'oauth',
      app_id: 'a.b',
      app_name: 'A',
      title: 'Sign in to A',
      connection_id: null,
      install_session_id: null,
      prompt_type: null,
    });
  });
});

describe('thread JSON parity', () => {
  it('serves has_unread and thread_kind next to unread_count and kind', async () => {
    h = await harness();
    const app = http({
      db: h.db,
      bus: h.bus,
      jobs: h.jobs,
      clock: h.clock,
      log: nullLogger,
      settings: h.settings,
      config: OtConfig.parse({}),
      chat: h.chat,
      blobsDir: h.blobsDir,
    });
    const list = async () =>
      ((await (await app.request('/threads')).json()) as { threads: ThreadJson[] }).threads.find((t) => t.id === MAIN)!;
    expect(await list()).toMatchObject({
      kind: 'main',
      thread_kind: THREAD_KIND_NODE,
      unread_count: 0,
      has_unread: false,
    });

    const { runId } = await h.agent.send(MAIN, { text: 'hello' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(await list()).toMatchObject({ unread_count: 1, has_unread: true, thread_kind: 'NODE' });

    const read = (await (
      await app.request('/threads/0/read', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as { thread: ThreadJson };
    expect(read.thread).toMatchObject({ unread_count: 0, has_unread: false, thread_kind: 'NODE' });
  });
});
