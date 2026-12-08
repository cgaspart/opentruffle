import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { LongJob, LongJobList } from '@opentruffle/agent';
import { THREAD_IDS } from '@opentruffle/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Booted, boot, type Client, signedIn, until } from './helpers.js';

/**
 * Long-context jobs through the composed server (§1.4 L4): the agent's job runner, the inference
 * long-context mode on the (fake) supervisor, and Dream's engine lock between them.
 */
describe('long-context jobs on the full server', { timeout: 60_000 }, () => {
  let b: Booted;
  let c: Client;
  const ANSWER = 'All twelve chapters take place in one small kitchen.';

  beforeAll(async () => {
    b = await boot({
      // 4 × 32K slots: a 30K-token document needs the long-context mode.
      config: { engines: { ctx_total: 131_072, parallel: 4 } },
      scenarios: [
        {
          name: 'long-job-answer',
          priority: 50,
          match: { system_contains: 'one-off long-context job' },
          steps: [{ text: ANSWER }],
        },
      ],
    });
    c = await signedIn(b.url);
  }, 60_000);

  afterAll(async () => {
    await b?.close();
  });

  const settled = async (id: string, status: LongJob['status'] = 'done') => {
    let job: LongJob | undefined;
    await until(async () => {
      job = (await c.req<{ job: LongJob }>('GET', `/api/long-jobs/${id}`)).body.job;
      return job?.status === status || job?.status === 'failed';
    });
    expect(job).toMatchObject({ status, error: status === 'done' ? null : expect.anything() });
    return job as LongJob;
  };

  const book = async (chars: number) =>
    b.ot.core.agent.attachments.put(new TextEncoder().encode('The kitchen was small. '.repeat(chars / 23)), {
      mime: 'text/plain',
      filename: 'novel.txt',
    });

  it('restarts core with the long context under the engine lock and posts the answer', async () => {
    const att = await book(120_000);
    const engine = await c.req<LongJobList>('GET', '/api/long-jobs');
    expect(engine.status).toBe(200);
    expect(engine.body.engine).toMatchObject({ available: true, active: false, slot_tokens: 32_768 });

    b.supervisor.calls.length = 0;
    const created = await c.req<{ job: LongJob }>('POST', '/api/long-jobs', {
      thread_id: THREAD_IDS.main,
      instruction: 'Where does the novel take place?',
      attachment_ids: [att.id],
    });
    expect(created.status).toBe(202);
    const id = created.body.job.id;
    const body = { job: await settled(id) };
    expect(body.job).toMatchObject({ mode: 'long', error: null });
    expect(b.supervisor.calls).toEqual([
      { op: 'stop', unit: 'ot-llm-core' },
      { op: 'start', unit: 'ot-llm-core', args: { ctx_total: 1_048_576 + 3 * 32_768, extra: ['--kv-unified'] } },
      { op: 'stop', unit: 'ot-llm-core' },
      { op: 'start', unit: 'ot-llm-core' },
    ]);
    expect(existsSync(join(b.dataDir, 'engines', 'long-context.json'))).toBe(false);
    const node = b.ot.core.agent.nodes.get(body.job.result_node_id ?? -1);
    expect(node?.content).toBe(ANSWER);
    expect(node?.data).toMatchObject({ purpose: 'long_job', long_job_id: id, status: 'done' });
    // The Dream lock is free again.
    expect(b.ot.core.dream.orchestrator.busy()).toBe(false);
  });

  it('waits while Dream holds the engines', async () => {
    const att = await book(120_000);
    let release!: () => void;
    const held = b.ot.core.dream.orchestrator.exclusive('a smoke test', () => new Promise<void>((r) => (release = r)));
    try {
      b.supervisor.calls.length = 0;
      const created = await c.req<{ job: LongJob }>('POST', '/api/long-jobs', {
        thread_id: THREAD_IDS.main,
        instruction: 'Summarise',
        attachment_ids: [att.id],
      });
      const id = created.body.job.id;
      const body = { job: await settled(id, 'waiting') };
      expect(body.job.error).toBe('the engines are busy (a smoke test)');
      expect(body.job.retry_at).not.toBeNull();
      expect(b.supervisor.calls).toEqual([]);
      const cancelled = await c.req<{ job: LongJob }>('POST', `/api/long-jobs/${id}/cancel`);
      expect(cancelled.body.job.status).toBe('cancelled');
      // A slot-sized job waits too: core may be stopped or restarting while the lock is held.
      const small = await book(4_000);
      const slotJob = await c.req<{ job: LongJob }>('POST', '/api/long-jobs', {
        thread_id: THREAD_IDS.main,
        instruction: 'Summarise',
        attachment_ids: [small.id],
      });
      const waiting = await settled(slotJob.body.job.id, 'waiting');
      expect(waiting).toMatchObject({ error: 'the engines are busy (a smoke test)', mode: null });
      await c.req('POST', `/api/long-jobs/${waiting.id}/cancel`);
    } finally {
      release();
      await held;
    }
  });

  it('refuses an engine profile switch while a job runs core with the long context', async () => {
    const att = await book(120_000);
    let release!: () => void;
    const gateOpen = new Promise<void>((r) => (release = r));
    // Hold the job inside its long-context run: the next answer request waits for the gate.
    const origStart = b.supervisor.start.bind(b.supervisor);
    b.supervisor.start = async (unit, args) => {
      await origStart(unit, args);
      if (args?.ctx_total) await gateOpen;
    };
    try {
      const created = await c.req<{ job: LongJob }>('POST', '/api/long-jobs', {
        thread_id: THREAD_IDS.main,
        instruction: 'Summarise',
        attachment_ids: [att.id],
      });
      const id = created.body.job.id;
      await until(() => b.ot.core.agent.longJobs.engineState().active);
      const res = await c.req<{ error: { code: string } }>('PUT', '/api/system/profile', { profile: 'lean' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('long_context_job');
      release();
      await settled(id);
    } finally {
      release();
      b.supervisor.start = origStart;
    }
  });
});
