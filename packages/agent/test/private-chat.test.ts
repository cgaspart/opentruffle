import { type MemoryApi, type Retriever, THREAD_IDS, type Tool } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { PRIVATE_IDLE_MS } from '../src/run-manager.js';
import { type Harness, harness, provider, schema, until } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const PRIVATE = THREAD_IDS.private;
const SECRET = 'xylophone4711';

const tool = (name: string, readOnlyHint: boolean): Tool => ({
  name,
  description: name,
  inputSchema: schema(),
  annotations: { readOnlyHint },
  execute: async () => ({ content: 'done' }),
});

/** Every table that holds `text` in some column. */
function tablesWith(text: string): string[] {
  const tables = h!.db
    .prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'chunks_vec%'")
    .all();
  return tables
    .filter((t) => JSON.stringify(h!.db.prepare(`SELECT * FROM "${t.name}"`).all()).includes(text))
    .map((t) => t.name);
}

describe('private chat', () => {
  it('reads memory, and leaves nothing once ended', async () => {
    const indexed: string[] = [];
    let recalls = 0;
    const memory = {
      customInstructions: () => '',
      profile: () => [],
      insightsAsOf: () => [],
      recallFor: async () => {
        recalls++;
        return { text: '', memory_ids: [], memories: [], history: [], tokens: 0 };
      },
    } as unknown as MemoryApi;
    const retriever = { index: (_o: unknown, text: string) => indexed.push(text) } as unknown as Retriever;
    h = await harness({ memory, retriever });
    const { runId } = await h.agent.send(PRIVATE, { text: `a long enough message about ${SECRET}, kept nowhere` });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(recalls).toBe(1);
    expect(h.events.some((e) => e.type === 'node.created')).toBe(true);
    // While open it is only in the thread itself.
    expect(tablesWith(SECRET)).toEqual(['nodes']);
    expect(indexed).toEqual([]);
    expect(h.agent.search.search(SECRET)).toEqual([]);
    expect(h.db.prepare("SELECT * FROM jobs WHERE type = 'memory.reflect'").all()).toEqual([]);

    await h.agent.manager.reset(PRIVATE, true);
    expect(tablesWith(SECRET)).toEqual([]);
    expect(tablesWith(runId)).toEqual([]);
  });

  it('gets read-only tools, and refuses the others', async () => {
    h = await harness();
    h.agent.registerProvider(
      provider('t', [tool('memory_search', true), tool('memory_write', false), tool('browser_open', true)]),
    );
    const names = h.agent.tools.toolset('private').map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['memory_search', 'history_search']));
    for (const n of ['memory_write', 'browser_open', 'context_message']) expect(names).not.toContain(n);

    const call = (name: string) => h!.agent.callTool(name, {}, { runId: 'r', threadId: PRIVATE, trigger: 'user' });
    expect(await call('memory_search')).toMatchObject({ content: 'done' });
    expect(await call('memory_write')).toMatchObject({ isError: true });
  });

  it('keeps its prompts off the engine disk cache', async () => {
    const persist: unknown[] = [];
    h = await harness({
      wrapChat: (c) => ({
        ...c,
        chat: (req, o) => {
          persist.push(req.cache_persist);
          return c.chat(req, o);
        },
      }),
    });
    for (const t of [PRIVATE, THREAD_IDS.main]) {
      const { runId } = await h.agent.send(t, { text: 'hi' });
      await h.agent.waitRun(runId, { timeoutMs: 5000 });
    }
    expect(persist).toEqual([false, undefined]);
  });

  it('takes no attachments, cannot be branched, and is not listed', async () => {
    h = await harness();
    const meta = await h.agent.attachments.put(new TextEncoder().encode('x'), { mime: 'text/plain' });
    await expect(h.agent.send(PRIVATE, { text: 'x', attachment_ids: [meta.id] })).rejects.toThrow(/no attachments/);
    const { nodeId } = await h.agent.send(PRIVATE, { text: 'hi' });
    expect(() => h!.agent.createSide({ parent_node_id: nodeId })).toThrow(/cannot be branched/);
    expect(h.agent.threads.list().map((t) => t.id)).not.toContain(PRIVATE);
    await h.agent.whenIdle();
  });

  it('is wiped after an idle hour', async () => {
    h = await harness();
    const { runId } = await h.agent.send(PRIVATE, { text: SECRET });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    h.clock.advance(PRIVATE_IDLE_MS);
    await until(() => h!.agent.nodes.page(PRIVATE, {}).nodes.length === 0, 3000, 'wipe');
  });

  it('is wiped at boot', async () => {
    h = await harness({ deferRecover: true });
    h.agent.nodes.insert(PRIVATE, { role: 'user', kind: 'message', content: SECRET });
    h.agent.recover();
    expect(tablesWith(SECRET)).toEqual([]);
  });
});
