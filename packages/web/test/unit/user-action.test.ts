import type { InstallSession, Node, Thread } from '@opentruffle/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { createElement as h, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildRows } from '../../src/views/convo/grouping.ts';
import { AssistantTurn, EventRow } from '../../src/views/convo/Message.tsx';
import { ThreadHeader } from '../../src/views/convo/ThreadHeader.tsx';
import {
  actionLabel,
  minimizeTarget,
  promptAction,
  promptState,
  settledText,
  type UserAction,
  userActionOf,
} from '../../src/views/convo/user-action.ts';

async function render(el: ReactElement, qc: QueryClient = new QueryClient()): Promise<string> {
  const root = createRootRoute({ component: () => el });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/convo'] }) });
  await router.load();
  return renderToStaticMarkup(h(QueryClientProvider, { client: qc }, h(RouterProvider, { router })));
}

const node = (o: Partial<Node> = {}): Node => ({
  id: 10,
  thread_id: 0,
  run_id: 'run-1',
  role: 'event',
  kind: 'action',
  content: 'app_install',
  data: { label: 'app_install', status: 'ok', tool: 'app_install' },
  reply_to: null,
  status: 'ok',
  pending_user_response: false,
  covers_from: null,
  covers_to: null,
  tokens: null,
  source_app: null,
  source_uri: null,
  occurred_at: null,
  created_at: Date.UTC(2026, 11, 8, 9, 52),
  ...o,
});

const setup = {
  type: 'setup',
  app_id: 'com.notion.mcp',
  app_name: 'Notion',
  connection_id: 'conn-1',
  install_session_id: 'sess-1',
  prompt_type: 'form',
  source: 'https://mcp.notion.com/mcp',
  title: 'Finish setting up Notion',
  detail: 'Notion needs a few details from you before I can use it.',
  state: 'pending',
};

const signIn = {
  type: 'oauth',
  app_id: 'com.notion.mcp',
  app_name: 'Notion',
  connection_id: 'conn-1',
  install_session_id: null,
  prompt_type: null,
  title: 'Sign in to Notion again',
  detail: 'Work: token revoked. Sign in again so I can keep using it.',
  state: 'pending',
};

const promptNode = (ua: object, o: Partial<Node> = {}) =>
  node({
    pending_user_response: true,
    data: { label: 'app_install', status: 'running', tool: 'app_install', user_action: ua },
    ...o,
  });

const session = (o: Partial<InstallSession> = {}): InstallSession => ({
  id: 'sess-1',
  app_id: 'com.notion.mcp',
  connection_id: 'conn-1',
  status: 'awaiting_user',
  step_index: 0,
  step_count: 1,
  step_type: 'oauth',
  prompt: { type: 'oauth', authorize_url: 'https://auth.notion.test/authorize?x=1' },
  error: null,
  ...o,
});

const ua = (raw: object): UserAction => userActionOf(promptNode(raw))!;

describe('userActionOf', () => {
  it('reads prompts from action nodes only, defensively', () => {
    expect(userActionOf(node())).toBeNull();
    expect(userActionOf(node({ kind: 'message', data: { user_action: setup } }))).toBeNull();
    expect(userActionOf(promptNode({ type: 'teleport' }))).toBeNull();
    expect(ua(setup)).toMatchObject({ type: 'setup', app_name: 'Notion', install_session_id: 'sess-1' });
    // Unknown states and malformed optional fields do not hide the prompt.
    expect(ua({ ...signIn, state: 'weird', detail: 5 })).toMatchObject({ state: 'pending', detail: undefined });
  });

  it('takes pending_user_response as the source of truth', () => {
    const p = ua(setup);
    expect(promptState({ pending_user_response: true }, p)).toBe('pending');
    expect(promptState({ pending_user_response: false }, { ...p, state: 'cancelled' })).toBe('cancelled');
    expect(promptState({ pending_user_response: false }, p)).toBe('done');
  });
});

describe('promptAction', () => {
  it('opens the OAuth page directly while the session waits on it', () => {
    const s = session();
    expect(promptAction(ua(setup), s)).toEqual({
      kind: 'oauth_link',
      url: 'https://auth.notion.test/authorize?x=1',
      session: s,
    });
    expect(actionLabel(promptAction(ua(setup), s), ua(setup))).toBe('Sign in to Notion');
  });

  it('resumes other waiting steps in the setup dialog', () => {
    const s = session({ step_type: 'secret', prompt: { type: 'form', fields: [] } });
    expect(promptAction(ua(setup), s)).toEqual({ kind: 'resume', session: s });
    expect(promptAction(ua(setup), session({ status: 'running', prompt: null }))).toMatchObject({ kind: 'resume' });
    expect(actionLabel({ kind: 'resume', session: s }, ua(setup))).toBe('Continue setup');
  });

  it('waits while the session loads, and starts over once it is gone or ended', () => {
    expect(promptAction(ua(setup), undefined)).toEqual({ kind: 'loading' });
    expect(promptAction(ua(setup), null)).toEqual({ kind: 'restart', source: 'https://mcp.notion.com/mcp' });
    expect(promptAction(ua(setup), session({ status: 'cancelled' }))).toEqual({
      kind: 'restart',
      source: 'https://mcp.notion.com/mcp',
    });
    expect(promptAction(ua({ ...setup, source: undefined }), null)).toEqual({ kind: 'settings' });
  });

  it('reconnects a connection that needs a new sign-in', () => {
    const a = promptAction(ua(signIn), null);
    expect(a).toEqual({ kind: 'reconnect', connectionId: 'conn-1' });
    expect(actionLabel(a, ua(signIn))).toBe('Sign in again');
  });

  it('describes how a prompt settled', () => {
    expect(settledText('done', ua(setup))).toBe('Notion is connected');
    expect(settledText('done', ua(signIn))).toBe('Signed in to Notion');
    expect(settledText('error', { ...ua(setup), error: 'bad token' })).toBe('It did not work: bad token');
    expect(settledText('cancelled', ua(setup))).toBe('The setup was cancelled');
    expect(settledText('superseded', ua(setup))).toBe('Asked again further down');
  });
});

describe('rendering prompts in Convo', () => {
  it('renders a run’s pending prompt inline in its turn instead of a chip', async () => {
    const rows = buildRows([promptNode(setup)]);
    const turn = rows.find((r) => r.kind === 'assistant');
    if (turn?.kind !== 'assistant') throw new Error('expected a turn');
    const html = await render(h(AssistantTurn, { row: turn, active: false }));
    expect(html).toContain('data-testid="user-action"');
    expect(html).toContain('data-state="pending"');
    expect(html).toContain('Finish setting up Notion');
    expect(html).toContain('Notion needs a few details from you');
    expect(html).not.toContain('data-testid="action-chip"');
  });

  it('renders a free-standing sign-in prompt (no run) as its own row', async () => {
    const n = promptNode(signIn, { run_id: null, content: 'Sign in to Notion again' });
    const rows = buildRows([n]);
    expect(rows.map((r) => r.kind)).toEqual(['separator', 'event']);
    const html = await render(h(EventRow, { node: n }));
    expect(html).toContain('aria-label="Sign-in request"');
    expect(html).toContain('Sign in again');
    expect(html).toContain('Settings → Apps');
  });

  it('collapses a settled prompt to a status line', async () => {
    const n = promptNode({ ...signIn, state: 'done' }, { pending_user_response: false, run_id: null });
    const html = await render(h(EventRow, { node: n }));
    expect(html).toContain('data-state="done"');
    expect(html).toContain('Signed in to Notion');
    expect(html).not.toContain('Sign in again');
  });

  it('keeps ordinary action chips', async () => {
    const rows = buildRows([node()]);
    const turn = rows.find((r) => r.kind === 'assistant');
    if (turn?.kind !== 'assistant') throw new Error('expected a turn');
    const html = await render(h(AssistantTurn, { row: turn, active: false }));
    expect(html).toContain('data-testid="action-chip"');
    expect(html).not.toContain('data-testid="user-action"');
  });
});

describe('minimize', () => {
  const thread = (o: Partial<Thread>): Thread => ({
    id: 5,
    kind: 'side',
    title: null,
    parent_thread_id: null,
    parent_node_id: null,
    card_id: null,
    hidden: false,
    last_read_node_id: null,
    latest_node_id: null,
    unread_count: 0,
    slot_hint: null,
    created_at: 0,
    updated_at: 0,
    ...o,
  });

  it('folds a card thread into its card and everything else back to Home', () => {
    expect(minimizeTarget(thread({ kind: 'card', card_id: 'card-1' }))).toEqual({
      to: '/',
      search: { card: 'card-1' },
    });
    expect(minimizeTarget(thread({ kind: 'side' }))).toEqual({ to: '/', search: {} });
    expect(minimizeTarget(undefined)).toEqual({ to: '/', search: {} });
  });

  it('puts the control top-right in the Convo header, after search', async () => {
    const html = await render(h(ThreadHeader, { thread: thread({ kind: 'main', id: 0 }), threadId: 0 }));
    const search = html.indexOf('aria-label="Search conversations"');
    const minimize = html.indexOf('data-testid="convo-minimize"');
    expect(search).toBeGreaterThan(-1);
    expect(minimize).toBeGreaterThan(search);
    expect(html).toContain('aria-label="Minimize to Home"');
    const card = await render(h(ThreadHeader, { thread: thread({ kind: 'card', card_id: 'c1' }), threadId: 5 }));
    expect(card).toContain('aria-label="Minimize to its card"');
  });
});
