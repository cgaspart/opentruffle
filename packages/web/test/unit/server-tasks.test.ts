import type { Node, ServerTask, ServerTaskDetailResponse } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { applyEvent } from '../../src/lib/events';
import { createQueryClient, qk } from '../../src/lib/query';
import { buildRows, isVisibleNode } from '../../src/views/convo/grouping';
import { builtinToolIcon } from '../../src/views/convo/tool-icons';
import { searchSections } from '../../src/views/settings/sections';

const sampleTask = (p: Partial<ServerTask> = {}): ServerTask => ({
  id: 'tsk_1',
  thread_id: 0,
  goal: 'Check disk usage',
  message: 'Planning next step',
  status: 'running',
  created_at: 100,
  updated_at: 120,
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
      content: 'Server task',
      data: {
        purpose: 'server_task',
        server_task_id: 'tsk_1',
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

  it('keeps task status in sync without persisting live output in query data', () => {
    const qc = createQueryClient();
    const initial: ServerTaskDetailResponse = { task: sampleTask(), steps: [] };
    qc.setQueryData(qk.serverTask('tsk_1'), initial);
    applyEvent(qc, {
      seq: 5,
      ts: 2000,
      type: 'server_task.updated',
      ephemeral: true,
      payload: { task: sampleTask({ message: '$ df -h' }), output: 'live data' },
    });
    expect(qc.getQueryData(qk.serverTask('tsk_1'))).toEqual({ task: sampleTask({ message: '$ df -h' }), steps: [] });
    qc.clear();
  });

  it('maps server_task_* built-in tools to Cpu icon and surfaces Server tasks in Settings search', () => {
    expect(builtinToolIcon('server_task_start')).toBe('Cpu');
    expect(builtinToolIcon('server_task_status')).toBe('Cpu');
    expect(builtinToolIcon('server_task_stop')).toBe('Cpu');
    const hits = searchSections('server tasks');
    expect(hits.some((s) => s.id === 'permissions')).toBe(true);
  });
});
