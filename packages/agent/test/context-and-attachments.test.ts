import { type ChatChunk, type ChatEngine, type ChatResult, JOB_TYPES, SLOTS, THREAD_IDS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { estimateTokens, isContextOverflowError, serializeWorkerChat, TRIGGER_PRIORITY } from '../src/index.js';
import { type Harness, harness } from './helpers.js';

const MAIN = THREAD_IDS.main;

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('estimateTokens (code/JSON density)', () => {
  it('keeps prose at ~chars/4 while weighting code/JSON denser', () => {
    const prose = 'This is a plain English sentence about work and travel';
    expect(estimateTokens(prose)).toBe(Math.ceil(prose.length / 4));

    const json = '{"name":"probe_attachments","args":{"path":"/home/user/repo/src/nodes.ts","lines":[1,2,3,4,5]}}';
    expect(estimateTokens(json)).toBeGreaterThan(Math.ceil(json.length / 4) * 1.25);
  });

  it('scales compaction trigger up when ctx_total provides larger slots', async () => {
    h = await harness({ config: { engines: { ctx_total: 1_048_576, parallel: 4 } } });
    expect(h.agent.compactor.triggerTokens).toBeGreaterThan(190_000);
    expect(h.agent.compactor.triggerTokens).toBeLessThan(262_144 - 8192);
  });
});

describe('isContextOverflowError', () => {
  it('recognizes llama-server and OpenAI context overflow errors across error chains', () => {
    expect(
      isContextOverflowError(
        new Error(
          'chat completion failed (400): request (132675 tokens) exceeds the available context size (131072 tokens), try increasing it',
        ),
      ),
    ).toBe(true);
    expect(isContextOverflowError(new Error('wrapper', { cause: new Error('maximum context length exceeded') }))).toBe(
      true,
    );
    expect(isContextOverflowError(new Error('network timeout'))).toBe(false);
  });
});

describe('serializeWorkerChat (slot 3 race protection)', () => {
  it('prevents background worker calls from interleaving between warmMain prefill and saveSlot', async () => {
    const events: string[] = [];
    let releaseWarmPrefill!: () => void;
    const warmPrefillStarted = new Promise<void>((r) => {
      releaseWarmPrefill = r;
    });
    let allowWarmFinish!: () => void;
    const warmGate = new Promise<void>((r) => {
      allowWarmFinish = r;
    });

    h = await harness({
      wrapChat: (raw) => ({
        ...raw,
        async complete(req, o) {
          if (o?.slot === SLOTS.worker && req.max_tokens === 1) {
            events.push('warm:prefill:start');
            releaseWarmPrefill();
            await warmGate;
            events.push('warm:prefill:end');
            return {
              text: '',
              tool_calls: [],
              finish_reason: 'length',
              usage: { prompt_tokens: 100, completion_tokens: 1 },
            };
          }
          if (o?.slot === SLOTS.worker) {
            events.push('other:complete');
            return {
              text: 'summary',
              tool_calls: [],
              finish_reason: 'stop',
              usage: { prompt_tokens: 20, completion_tokens: 5 },
            };
          }
          return raw.complete(req, o);
        },
        async saveSlot(slot, name) {
          events.push(`warm:saveSlot:${slot}:${name}`);
          return raw.saveSlot(slot, name);
        },
      }),
    });

    const workerChat = serializeWorkerChat(h.chat, () => h!.agent.slots);
    h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'old question' });
    h.agent.nodes.insert(MAIN, { role: 'assistant', kind: 'message', content: 'old answer' });
    h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'latest question' });

    const compactPromise = h.agent.compactor.compact(MAIN);
    await warmPrefillStarted;

    // A background caller (e.g. memory.reflect) tries to use slot 3 while warmMain is prefilling.
    const reflectPromise = workerChat.complete(
      { messages: [{ role: 'user', content: 'reflect' }] },
      { slot: SLOTS.worker },
    );

    // Let microtasks flush; reflect must not jump ahead of saveSlot.
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(['other:complete', 'warm:prefill:start']);

    allowWarmFinish();
    await Promise.all([compactPromise, reflectPromise]);

    const prefillEnd = events.indexOf('warm:prefill:end');
    const saveIdx = events.indexOf('warm:saveSlot:3:main-compacted');
    const reflectIdx = events.lastIndexOf('other:complete');
    expect(prefillEnd).toBeGreaterThanOrEqual(0);
    expect(saveIdx).toBeGreaterThan(prefillEnd);
    expect(reflectIdx).toBeGreaterThan(saveIdx);
  });

  it('preempts a lower-priority background call on slot 3 and retries it after release', async () => {
    h = await harness();
    let reflectAttempts = 0;
    let firstAborted = false;
    let firstStarted!: () => void;
    const started = new Promise<void>((r) => {
      firstStarted = r;
    });

    const fakeEngine: ChatEngine = {
      async *chat() {},
      async complete(_req, o): Promise<ChatResult> {
        reflectAttempts++;
        if (reflectAttempts === 1) {
          firstStarted();
          await new Promise<void>((_res, rej) => {
            o?.signal?.addEventListener(
              'abort',
              () => {
                firstAborted = true;
                rej(o.signal?.reason ?? new Error('aborted'));
              },
              { once: true },
            );
          });
        }
        return { text: 'reflected', tool_calls: [], finish_reason: 'stop' };
      },
      async saveSlot() {},
      async restoreSlot() {
        return false;
      },
      async setAdapterScales() {},
      async health() {
        return { status: 'ok', slots_idle: 4, slots_busy: 0 };
      },
    };

    const workerChat = serializeWorkerChat(fakeEngine, () => h!.agent.slots);
    const reflectP = workerChat.complete({ messages: [{ role: 'user', content: 'r' }] }, { slot: SLOTS.worker });
    await started;

    // Higher-priority worker (e.g. compaction at TRIGGER_PRIORITY.worker) preempts background reflect.
    const lease = await h.agent.slots.acquire(SLOTS.worker, {
      priority: TRIGGER_PRIORITY.worker,
      preemptible: false,
    });
    expect(firstAborted).toBe(true);
    lease.release();

    const res = await reflectP;
    expect(res.text).toBe('reflected');
    expect(reflectAttempts).toBe(2);
  });
});

describe('overflow recovery and length truncation', () => {
  it('compacts inline and retries step 0 once when the engine returns a 400 context overflow', async () => {
    let chatAttempts = 0;
    h = await harness({
      wrapChat: (raw) => ({
        ...raw,
        async *chat(): AsyncIterable<ChatChunk> {
          chatAttempts++;
          if (chatAttempts === 1) {
            throw new Error(
              'chat completion failed (400): request (132675 tokens) exceeds the available context size (131072 tokens), try increasing it',
            );
          }
          yield { type: 'text', delta: 'Recovered after compaction.' };
          yield { type: 'done', finish_reason: 'stop' };
        },
        async complete(req, o) {
          if (o?.slot === SLOTS.worker && req.max_tokens === 1) {
            return { text: '', tool_calls: [], finish_reason: 'length' };
          }
          return { text: '## Topics\n- Earlier conversation', tool_calls: [], finish_reason: 'stop' };
        },
      }),
    });

    // Seed an earlier turn so compaction has a span to summarize even though activeTokens < trigger.
    h.agent.nodes.insert(MAIN, { role: 'user', kind: 'message', content: 'Earlier user message' });
    h.agent.nodes.insert(MAIN, { role: 'assistant', kind: 'message', content: 'Earlier assistant reply' });

    const { runId } = await h.agent.send(MAIN, { text: 'Explain what is going on' });
    const { run } = await h.agent.waitRun(runId, { timeoutMs: 10_000 });
    expect(run.status).toBe('ok');
    expect(chatAttempts).toBe(2);

    const summaries = h.agent.nodes.query("SELECT * FROM nodes WHERE thread_id = ? AND kind = 'summary'", MAIN);
    expect(summaries.length).toBe(1);
    const reply = h.agent.nodes.query(
      "SELECT * FROM nodes WHERE run_id = ? AND role = 'assistant' AND kind = 'message'",
      runId,
    )[0];
    expect(reply?.content).toBe('Recovered after compaction.');
  });

  it('fails the run and enqueues forced compaction when truncated mid-thinking with no reply', async () => {
    h = await harness({
      wrapChat: (raw) => ({
        ...raw,
        async *chat(): AsyncIterable<ChatChunk> {
          yield { type: 'thinking', delta: 'Still reasoning when context runs out —' };
          yield { type: 'done', finish_reason: 'length' };
        },
      }),
    });

    const { runId } = await h.agent.send(MAIN, { text: 'Keep going' });
    const { run } = await h.agent.waitRun(runId, { timeoutMs: 10_000 });
    expect(run.status).toBe('error');
    expect(run.error).toMatch(/truncated at the context limit/i);

    const thinking = h.agent.nodes.query("SELECT * FROM nodes WHERE run_id = ? AND kind = 'thinking'", runId)[0];
    expect(thinking?.data?.truncated).toBe(true);

    const compactJobs = h.db
      .prepare<{ payload: string }>("SELECT payload FROM jobs WHERE type = ? AND state = 'queued'")
      .all(JOB_TYPES.compaction);
    expect(compactJobs.some((j) => JSON.parse(j.payload).force === true)).toBe(true);
  });

  it('marks partial text truncated and forces compaction when truncated mid-answer', async () => {
    h = await harness({
      wrapChat: (raw) => ({
        ...raw,
        async *chat(): AsyncIterable<ChatChunk> {
          yield { type: 'text', delta: 'Partial answer before cutoff' };
          yield { type: 'done', finish_reason: 'length' };
        },
      }),
    });

    const { runId } = await h.agent.send(MAIN, { text: 'Write a lot' });
    const { run } = await h.agent.waitRun(runId, { timeoutMs: 10_000 });
    expect(run.status).toBe('ok');

    const msg = h.agent.nodes.query(
      "SELECT * FROM nodes WHERE run_id = ? AND kind = 'message' AND role = 'assistant'",
      runId,
    )[0];
    expect(msg?.content).toBe('Partial answer before cutoff');
    expect(msg?.data?.truncated).toBe(true);

    const compactJobs = h.db
      .prepare<{ payload: string }>("SELECT payload FROM jobs WHERE type = ? AND state = 'queued'")
      .all(JOB_TYPES.compaction);
    expect(compactJobs.some((j) => JSON.parse(j.payload).force === true)).toBe(true);
  });
});

describe('attachment_create built-in tool', () => {
  it('saves a file and attaches it to the assistant reply node', async () => {
    const pdfBase64 = Buffer.from('%PDF-1.4\n%fake\n%%EOF\n').toString('base64');
    h = await harness({
      scenarios: [
        {
          name: 'attach-call',
          match: { last_user_regex: 'send the report', has_tool_result: false },
          steps: [
            {
              tool_call: {
                name: 'attachment_create',
                args: {
                  filename: 'roadmap.pdf',
                  content: pdfBase64,
                  encoding: 'base64',
                  mime: 'application/pdf',
                },
              },
            },
          ],
        },
        {
          name: 'attach-done',
          match: { last_user_regex: 'send the report', has_tool_result: true },
          steps: [{ text: 'Here is your PDF.' }],
        },
      ],
    });

    const { runId } = await h.agent.send(MAIN, { text: 'Please send the report' });
    const { run } = await h.agent.waitRun(runId, { timeoutMs: 10_000 });
    expect(run.status).toBe('ok');

    const reply = h.agent.nodes.query(
      "SELECT * FROM nodes WHERE run_id = ? AND role = 'assistant' AND kind = 'message'",
      runId,
    )[0];
    expect(reply?.attachments?.length).toBe(1);
    expect(reply?.attachments?.[0]).toMatchObject({
      filename: 'roadmap.pdf',
      mime: 'application/pdf',
    });
  });

  it('refuses attachment_create in private chat', async () => {
    h = await harness();
    const res = await h.agent.callTool(
      'attachment_create',
      { filename: 'note.txt', content: 'secret' },
      { runId: 'r1', threadId: THREAD_IDS.private, trigger: 'user' },
    );
    expect('isError' in res && res.isError).toBe(true);
  });
});
