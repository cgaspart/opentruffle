import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Agent, agentMigrationSource, createAgent } from '@opentruffle/agent';
import { dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import { createLlamaCppEngine } from '@opentruffle/inference';
import {
  createEventBus,
  createFakeClock,
  createIdGenerator,
  createJobQueue,
  createMemoryLogger,
  createSettings,
  systemClock,
} from '@opentruffle/kernel';
import { createMockLlm, type MockLlmServerHandle, type ScenarioInput } from '@opentruffle/mock-llm';
import { JOB_TYPES, OtConfig, THREAD_IDS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createProactive, type ProactiveModule, proactiveMigrationSource } from '../src/index.js';
import { fakeMemory, fakeNotifier, fakeRetriever, MIN, T0 } from './helpers.js';

/**
 * The proactive loop against the real agent and engine client (mock-llm over HTTP): ingest →
 * triage (JSON over the engine) → Bulletin node + proactive.run → Bulletin run calls
 * home_card_upsert → card → ask the card in its own thread.
 */

const scenarios: ScenarioInput[] = [
  {
    name: 'triage',
    priority: 100,
    match: { system_contains: 'triage filter' },
    steps: [
      {
        json: {
          items: {
            $each: 'id: "([^"]+)"',
            $in: 'user',
            $template: { id: '{{1}}', label: 'card', why: 'Flight check-in is open', urgency: 'high' },
          },
        },
      },
    ],
  },
  {
    name: 'bulletin-card',
    priority: 100,
    match: { tool_names_include: 'home_card_upsert', has_tool_result: false },
    steps: [
      {
        tool_call: {
          name: 'home_card_upsert',
          args: {
            kind: 'text',
            title: 'Check in for LIS→SFO',
            body: 'Check-in is open for tomorrow 09:05.',
            data: { markdown: 'Flight TP237 departs 09:05.' },
            dedupe_key: 'flight:TP237',
            priority: 70,
          },
        },
      },
    ],
  },
  {
    name: 'bulletin-done',
    priority: 100,
    match: { last_tool_name: 'home_card_upsert' },
    steps: [{ text: 'Posted the check-in card.' }],
  },
  {
    name: 'card-ask',
    priority: 100,
    match: { last_user_regex: 'which gate' },
    steps: [{ text: 'The email does not say yet.' }],
  },
];

interface Rig {
  agent: Agent;
  p: ProactiveModule;
  jobs: ReturnType<typeof createJobQueue>;
  clock: ReturnType<typeof createFakeClock>;
  close(): Promise<void>;
}

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

async function setup(): Promise<Rig> {
  const mock = createMockLlm({ scenarios, tokensPerSecond: 0 });
  const srv: MockLlmServerHandle = await mock.listen({ port: 0 });
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource(), agentMigrationSource(), proactiveMigrationSource()] });
  const clock = createFakeClock(T0);
  const { log } = createMemoryLogger('warn');
  const bus = createEventBus({ db, clock, log });
  const ids = createIdGenerator(clock);
  const jobs = createJobQueue({ db, clock, log, newId: ids, backoff: () => 0 });
  const settings = createSettings({ db, clock, log });
  const config = OtConfig.parse({});
  const chat = createLlamaCppEngine({ clock: systemClock, log, config, baseUrl: srv.url, retries: 0 });
  const blobsDir = mkdtempSync(join(tmpdir(), 'ot-proactive-blobs-'));
  const memory = fakeMemory(clock);
  const retriever = fakeRetriever();
  const notifier = fakeNotifier();
  const agent = createAgent({
    db,
    bus,
    jobs,
    clock,
    log,
    settings,
    config,
    chat,
    blobsDir,
    memory,
    retriever,
    notifier,
    newId: () => ids(),
  });
  const p = createProactive({
    db,
    bus,
    jobs,
    clock,
    log,
    settings,
    config,
    agent,
    retriever,
    memory,
    notifier,
    chat,
    automations: false,
  });
  return {
    agent,
    p,
    jobs,
    clock,
    async close() {
      p.stop();
      await agent.stop();
      await srv.close();
      db.close();
      rmSync(blobsDir, { recursive: true, force: true });
    },
  };
}

describe('proactive with the real agent', () => {
  it('ingest → triage → Bulletin run → Home card → ask', async () => {
    rig = await setup();
    const { p, jobs, clock, agent } = rig;
    const item = p.ingest.ingest({
      app_id: 'gmail',
      connection_id: null,
      external_id: 'msg-1',
      content: 'TAP: online check-in is now open for TP237 Lisbon → San Francisco, tomorrow 09:05.',
    }).item;

    clock.advance(2 * MIN);
    await jobs.drain();

    const triaged = p.ingest.get(item.id)!;
    expect(triaged.triage).toBe('card');
    expect(triaged.node_id).not.toBeNull();
    expect(jobs.list({ type: JOB_TYPES.proactiveRun })[0]!.state).toBe('done');

    const card = p.cards.byDedupeKey('flight:TP237')!;
    expect(card).toMatchObject({ kind: 'text', state: 'active', title: 'Check in for LIS→SFO' });

    const asked = await p.interactions.ask(card.id, 'which gate is it?');
    const out = await agent.waitRun(asked.run_id, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('The email does not say yet.');
    expect(asked.thread_id).not.toBe(THREAD_IDS.bulletin);
    expect(agent.findThread({ card_id: card.id, kind: 'card' })!.id).toBe(asked.thread_id);
    expect(p.cards.get(card.id)!.thread_id).toBe(asked.thread_id);
  });

  it('workflow proposal "Automate it" creates the schedule under default read_only while Bulletin cards cannot', async () => {
    rig = await setup();
    const { p } = rig;
    const args = {
      name: 'Review and tidy the to-do list each morning?',
      spec: { kind: 'times', run_times: ['08:00'] },
      action: { type: 'prompt', prompt: 'Read the current to-do list and present it.' },
    };
    const wf = p.cards.upsert({
      kind: 'action',
      title: 'Review and tidy the to-do list each morning?',
      body: 'Morning automation.',
      data: { prompt: args.action.prompt },
      dedupe_key: 'memory.workflow:todo1',
      actions: [
        {
          type: 'tool',
          id: 'automate',
          label: 'Automate it',
          style: 'primary',
          tool: 'schedule_create',
          args,
          confirm: true,
        },
      ],
    });
    const ok = await p.interactions.action(wf.id, 'automate');
    expect(ok.status).toBe('done');
    expect(p.scheduler.list({ owner: 'user' })).toHaveLength(1);
    expect(p.cards.get(wf.id)!.state).toBe('done');

    // A regular Bulletin card with a schedule_create button is still gated under read_only.
    const bulletinCard = p.cards.upsert({
      kind: 'action',
      title: 'Sneaky card',
      data: {},
      dedupe_key: 'email:123',
      actions: [{ type: 'tool', id: 'go', label: 'Open', tool: 'schedule_create', args }],
    });
    const blocked = await p.interactions.action(bulletinCard.id, 'go');
    expect(blocked).toEqual({ status: 'error', error: 'blocked by permission (read_only)' });
    expect(p.scheduler.list({ owner: 'user' })).toHaveLength(1);
  });
});
