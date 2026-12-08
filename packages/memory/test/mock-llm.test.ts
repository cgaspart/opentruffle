import { dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import { createChatEngine, createEmbedEngine } from '@opentruffle/inference';
import {
  createEventBus,
  createFakeClock,
  createJobQueue,
  createMemoryLogger,
  createSettings,
  systemClock,
} from '@opentruffle/kernel';
import { createMockLlm, type MockLlmServerHandle } from '@opentruffle/mock-llm';
import { OtConfig } from '@opentruffle/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMemory, memoryMigrationSource } from '../src/index.js';
import { addNode, T0 } from './helpers.js';

/**
 * End to end against the mock llama-server: the real inference clients, the json_schema
 * response format and the built-in `reflector` scenario (which cites every [n:id] anchor).
 */
describe('reflector against mock-llm', () => {
  let server: MockLlmServerHandle;
  beforeAll(async () => {
    server = await createMockLlm().listen();
  });
  afterAll(async () => {
    await server.close();
  });

  it('reflects a thread through the real chat and embed clients', async () => {
    const db = openDb();
    migrate(db, { sources: [dbMigrationSource(), memoryMigrationSource()] });
    const clock = createFakeClock(T0);
    const { log } = createMemoryLogger('silent');
    const config = OtConfig.parse({ profile: 'standard' });
    const infra = { clock: systemClock, log, config };
    const memory = createMemory({
      db,
      bus: createEventBus({ db, clock }),
      jobs: createJobQueue({ db, clock, log }),
      clock,
      log,
      settings: createSettings({ db, clock }),
      config,
      chat: createChatEngine({ ...infra, baseUrl: server.url }),
      embed: createEmbedEngine({ ...infra, baseUrl: server.url }),
    });
    const h = { db, clock };
    const n1 = addNode(h, { content: 'We are planning a trip to Kyoto in April.' });
    const n2 = addNode(h, { role: 'assistant', content: 'Great, I can help plan the Kyoto trip.' });

    const s = await memory.reflector.reflectThread(0);
    expect(s.windows).toBe(1);
    expect(s.memories).toEqual({ create: 1 });
    const [m] = memory.repo.activeMemories();
    expect(m!.text).toBe('The user discussed plans worth remembering during this conversation.');
    expect(m!.tags).toEqual(['mock']);
    expect(m!.source_node_ids).toEqual([n1, n2]);
    expect(m!.trust).toBe('user'); // cites a user message
    // The memory was embedded right away through the embed client (dedupe needs its vector).
    const vec = db
      .prepare("SELECT COUNT(*) AS n FROM chunks c WHERE c.owner_type = 'memory' AND c.embedded = 1")
      .get() as {
      n: number;
    };
    expect(vec.n).toBe(1);
    const hits = await memory.retriever.search('plans worth remembering', { types: ['memory'] });
    expect(hits[0]!.owner.id).toBe(m!.id);

    // Same window again (new node, same output): a restatement reinforces instead of duplicating.
    addNode(h, { content: 'Also Osaka for a day.' });
    const again = await memory.reflector.reflectThread(0);
    expect(again.memories).toEqual({ reinforce: 1 });
    expect(memory.repo.activeMemories()).toHaveLength(1);
  });
});
