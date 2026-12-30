import type { Node, ServerTask, ServerTaskDetailResponse } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { applyEvent } from '../../src/lib/events';
import { createQueryClient, qk } from '../../src/lib/query';
import { buildRows, isVisibleNode } from '../../src/views/convo/grouping';
import { builtinToolIcon } from '../../src/views/convo/tool-icons';
import { searchSections } from '../../src/views/settings/sections';

const sampleTask = (p: Partial<ServerTask> = {}): ServerTask => ({
  id: 'tsk_1',
  parent_task_id: null,
  thread_id: 0,
  run_id: 'r1',
  card_node_id: 42,
  kind: 'model_download',
  title: 'Downloading Mistral',
  goal: 'Download the latest Mistral model',
  source_message: 'Download the latest Mistral model',
  source_node_id: 40,
  sender_origin: { kind: 'owner_session', actor_id: 'device:d1' },
  status: 'running',
  progress_label: '8.2 GB of 15.0 GB',
  bytes_done: 8_200_000_000,
  bytes_total: 15_000_000_000,
  plan: null,
  plan_revision: 1,
  grant_id: 'gr_1',
  login_url: null,
  login_label: null,
  verification: null,
  summary: null,
  recovery_actions: [],
  error: null,
  needs_enable: false,
  can_undo: false,
  created_at: 1000,
  started_at: 1001,
  ended_at: null,
  updated_at: 1002,
  ...p,
});

describe('web server-task UI integration helpers', () => {
  it('treats server_task context nodes as visible Convo rows', () => {
    const node: Node = {
      id: 42,
      thread_id: 0,
      run_id: null,
      role: 'context',
      kind: 'context_item',
      content: 'Downloading Mistral · 8.2 GB of 15.0 GB',
      data: {
        purpose: 'server_task',
        server_task_id: 'tsk_1',
        server_task_status: 'running',
        server_task_kind: 'model_download',
        title: 'Downloading Mistral',
      },
      reply_to: null,
      status: 'ok',
      pending_user_response: false,
      covers_from: null,
      covers_to: null,
      tokens: null,
      source_app: null,
      source_uri: null,
      occurred_at: null,
      created_at: 1000,
    };
    expect(isVisibleNode(node)).toBe(true);
    const rows = buildRows([node]);
    expect(rows.some((r) => r.kind === 'context' && r.node.id === 42)).toBe(true);
  });

  it('patches TanStack Query server-task detail and parent child list on server_task.updated SSE events', () => {
    const qc = createQueryClient();
    const initial: ServerTaskDetailResponse = {
      task: sampleTask({ bytes_done: 1_000 }),
      steps: [],
      children: [],
      file_changes: [],
      grant: null,
    };
    qc.setQueryData(qk.serverTask('tsk_1'), initial);

    applyEvent(qc, {
      seq: 5,
      ts: 2000,
      type: 'server_task.updated',
      ephemeral: true,
      payload: { task: sampleTask({ bytes_done: 9_000_000_000, progress_label: '9.0 GB of 15.0 GB' }) },
    });

    const updated = qc.getQueryData<ServerTaskDetailResponse>(qk.serverTask('tsk_1'));
    expect(updated?.task.bytes_done).toBe(9_000_000_000);
    expect(updated?.task.progress_label).toBe('9.0 GB of 15.0 GB');

    // Child updates patch the composite parent detail too.
    qc.setQueryData<ServerTaskDetailResponse>(qk.serverTask('parent_1'), {
      task: sampleTask({ id: 'parent_1', kind: 'composite' }),
      steps: [],
      children: [sampleTask({ id: 'child_1', parent_task_id: 'parent_1', status: 'queued' })],
      file_changes: [],
      grant: null,
    });
    applyEvent(qc, {
      seq: 6,
      ts: 2001,
      type: 'server_task.updated',
      payload: { task: sampleTask({ id: 'child_1', parent_task_id: 'parent_1', status: 'done' }) },
    });
    const parent = qc.getQueryData<ServerTaskDetailResponse>(qk.serverTask('parent_1'));
    expect(parent?.children[0]?.status).toBe('done');
  });

  it('maps server_task_* built-in tools to Cpu icon and surfaces Server tasks in Settings search', () => {
    expect(builtinToolIcon('server_task_start')).toBe('Cpu');
    expect(builtinToolIcon('server_task_status')).toBe('Cpu');
    expect(builtinToolIcon('server_task_stop')).toBe('Cpu');
    const hits = searchSections('server tasks');
    expect(hits.some((s) => s.id === 'permissions')).toBe(true);
  });
});
