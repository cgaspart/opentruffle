import { Worker } from 'node:worker_threads';
import { createMemoryLogger } from '@opentruffle/kernel';
import { describe, expect, it } from 'vitest';
import { SherpaWorker, WorkerCrashedError } from '../src/engine.js';

/**
 * A scripted stand-in for worker.ts: answers `init`, and never answers anything else (a request
 * stuck in native code, with others queued behind it).
 */
const STUCK_WORKER = `
const { parentPort } = require('node:worker_threads');
parentPort.on('message', (m) => {
  if (m.op === 'init') parentPort.postMessage({ id: m.id, ok: true, result: null });
});
`;

describe('SherpaWorker', () => {
  it('fails every request queued on a worker it replaces after a timeout, not just the one that timed out', async () => {
    const { log, records } = createMemoryLogger('debug');
    let spawned = 0;
    const w = new SherpaWorker({ role: 'stt', stt: null }, log, 400, () => {
      spawned++;
      return new Worker(STUCK_WORKER, { eval: true });
    });
    try {
      await w.start();
      const t0 = Date.now();
      const first = w.request('transcribe', { samples: new Float32Array(16), sampleRate: 16000 });
      await new Promise((r) => setTimeout(r, 150));
      const second = w.request('vad.accept', { vad: 1, samples: new Float32Array(16) });
      const [a, b] = await Promise.allSettled([first, second]);
      expect(a).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/timed out/) } });
      expect(b.status).toBe('rejected');
      const reason = (b as PromiseRejectedResult).reason as Error;
      expect(reason).toBeInstanceOf(WorkerCrashedError);
      expect(reason.message).toMatch(/worker stopped: request transcribe timed out/);
      // Rejected together with the stuck request, well before its own 400 ms timer would fire.
      expect(Date.now() - t0).toBeLessThan(150 + 380);
      expect(records.some((r) => r.msg === 'speech worker timed out; restarting')).toBe(true);

      // The next request starts a fresh worker.
      await w.start();
      expect(spawned).toBe(2);
    } finally {
      await w.close();
    }
  });
});
