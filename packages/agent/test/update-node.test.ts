import { THREAD_IDS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentError } from '../src/index.js';
import { type Harness, harness } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** `AgentApi.updateNode` (shared interfaces.ts): how other modules patch a node they appended. */
describe('AgentApi.updateNode', () => {
  it('patches a node, merges data on request and tells clients', async () => {
    h = await harness({ recover: false });
    const id = h.agent.appendNode(THREAD_IDS.main, {
      role: 'event',
      kind: 'action',
      content: 'Notion',
      data: { label: 'Notion', status: 'running', tool: 'app_install' },
      pending_user_response: true,
    });

    const merged = h.agent.updateNode(id, { data: { status: 'ok' }, mergeData: true });
    expect(merged.data).toEqual({ label: 'Notion', status: 'ok', tool: 'app_install' });
    expect(merged.pending_user_response).toBe(true);

    const replaced = h.agent.updateNode(id, {
      data: { label: 'Notion', status: 'error' },
      pending_user_response: false,
    });
    expect(replaced.data).toEqual({ label: 'Notion', status: 'error' });
    expect(replaced.pending_user_response).toBe(false);
    expect(h.agent.nodes.get(id)).toMatchObject({ data: { status: 'error' }, pending_user_response: false });

    const updates = h.events.filter(
      (e) => e.type === 'node.updated' && (e.payload as { node: { id: number } }).node.id === id,
    );
    expect(updates).toHaveLength(2);
  });

  it('refuses a node that does not exist', async () => {
    h = await harness({ recover: false });
    expect(() => h!.agent.updateNode(999_999, { content: 'x' })).toThrow(AgentError);
  });
});
