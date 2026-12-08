import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { createMemoryLogger } from '@opentruffle/kernel';
import { describe, expect, it } from 'vitest';
import { SpeechUnavailableError } from '../src/audio/errors.js';
import { SherpaWorker, StaleVadError, WorkerCrashedError, type WorkerProcess } from '../src/engine.js';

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

/** Spawn a scripted Node child process using the same advanced IPC serialization as production. */
function spawnScript(code: string): WorkerProcess {
  return spawn(process.execPath, ['-e', code], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    serialization: 'advanced',
  });
}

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
      const first = w.request('transcribe', { samples: new Float32Array(16), sampleRate: 16000 });
      await new Promise((r) => setTimeout(r, 150));
      const second = w.request('vad.accept', { vad: 1, samples: new Float32Array(16) });
      const [a, b] = await Promise.allSettled([first, second]);
      expect(a).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/timed out/) } });
      expect(b.status).toBe('rejected');
      const reason = (b as PromiseRejectedResult).reason as Error;
      expect(reason).toBeInstanceOf(WorkerCrashedError);
      // Rejected together with the stuck request (its own 400 ms timer, started later, would have
      // said "request vad.accept timed out"), whatever the wall-clock time under load.
      expect(reason.message).toMatch(/worker stopped: request transcribe timed out/);
      expect(records.some((r) => r.msg === 'speech worker timed out; restarting')).toBe(true);

      // The next request starts a fresh worker.
      await w.start();
      expect(spawned).toBe(2);
    } finally {
      await w.close();
    }
  });

  it('isolates child-process SIGSEGV crashes and restarts cleanly on the next request (CR-10)', async () => {
    const { log } = createMemoryLogger('debug');
    let spawned = 0;
    const w = new SherpaWorker({ role: 'tts', tts: {} as never }, log, 5_000, () => {
      const idx = ++spawned;
      return spawnScript(`
        process.on('disconnect', () => process.exit(0));
        process.on('message', (m) => {
          if (m.op === 'init') return process.send({ id: m.id, ok: true, result: { ok: true } });
          if (m.op === 'tts' && ${idx} === 1) {
            process.kill(process.pid, 'SIGSEGV');
            return;
          }
          process.send({ id: m.id, ok: true, result: { samples: new Float32Array([0.25]), sampleRate: 24000 } });
        });
      `);
    });
    try {
      await w.start();
      const genBefore = w.generation;
      await expect(w.request('tts', { text: 'crash', sid: 0, speed: 1 })).rejects.toThrow(WorkerCrashedError);
      expect(w.generation).toBeGreaterThan(genBefore);
      expect(w.isLive(genBefore)).toBe(false);

      // Subsequent call restarts a fresh child process and succeeds.
      const audio = await w.request('tts', { text: 'ok', sid: 0, speed: 1 });
      expect(spawned).toBe(2);
      expect(audio.samples).toBeInstanceOf(Float32Array);
      expect(audio.samples[0]).toBeCloseTo(0.25);
    } finally {
      await w.close();
    }
  });

  it('cleans up pending/timer cleanly when IPC send throws synchronously (HI-28)', async () => {
    const { log } = createMemoryLogger('debug');
    const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    let failNext = true;
    const mockProc: WorkerProcess = {
      connected: true,
      on(ev, fn) {
        const list = listeners.get(ev) ?? [];
        list.push(fn as (...args: unknown[]) => void);
        listeners.set(ev, list);
      },
      send(msg) {
        if (msg.op === 'init') {
          queueMicrotask(() => {
            for (const fn of listeners.get('message') ?? []) fn({ id: msg.id, ok: true, result: { ok: true } });
          });
          return true;
        }
        if (failNext) {
          failNext = false;
          throw new TypeError('cannot serialize value');
        }
        queueMicrotask(() => {
          for (const fn of listeners.get('message') ?? []) {
            fn({ id: msg.id, ok: true, result: { numSpeakers: 54, sampleRate: 24000 } });
          }
        });
        return true;
      },
      kill() {
        queueMicrotask(() => {
          for (const fn of listeners.get('exit') ?? []) fn(0, null);
        });
        return true;
      },
    };
    const w = new SherpaWorker({ role: 'tts', tts: {} as never }, log, 200, () => mockProc);
    try {
      await w.start();
      await expect(w.request('tts.info', {})).rejects.toThrow(/cannot serialize/);
      // Healthy worker stays usable and no leaked timer kills it after 200 ms.
      await new Promise((r) => setTimeout(r, 260));
      const info = await w.request('tts.info', {});
      expect(info.numSpeakers).toBe(54);
    } finally {
      await w.close();
    }
  });

  it('prevents head-of-line timeout cascade and rejects queue overflow with 503 (HI-30)', async () => {
    const { log } = createMemoryLogger('debug');
    const w = new SherpaWorker(
      { role: 'tts', tts: {} as never },
      log,
      280,
      () =>
        spawnScript(`
          process.on('disconnect', () => process.exit(0));
          process.on('message', (m) => {
            if (m.op === 'init') return process.send({ id: m.id, ok: true, result: { ok: true } });
            setTimeout(() => {
              process.send({ id: m.id, ok: true, result: { numSpeakers: 54, sampleRate: 24000 } });
            }, 170);
          });
        `),
      { maxQueueSize: 1 },
    );
    try {
      await w.start();
      // 1 active + 1 queued = within maxQueueSize (1); a 3rd concurrent request rejects immediately with 503.
      const p1 = w.request('tts.info', {});
      const p2 = w.request('tts.info', {});
      await expect(w.request('tts.info', {})).rejects.toThrow(SpeechUnavailableError);
      // Total elapsed (~340 ms) exceeds per-request timeout (280 ms), yet BOTH succeed because p2's
      // timeout is armed only when dispatched after p1 finishes.
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.numSpeakers).toBe(54);
      expect(r2.numSpeakers).toBe(54);
    } finally {
      await w.close();
    }
  });

  it('does not respawn a dead worker on requestOn / vad.close and recovers from init timeout (HI-30)', async () => {
    const { log } = createMemoryLogger('debug');
    let spawned = 0;
    const w = new SherpaWorker(
      { role: 'stt', stt: null },
      log,
      5_000,
      () => {
        const idx = ++spawned;
        if (idx === 1) {
          // Never answers init -> triggers initTimeoutMs.
          return spawnScript(`process.on('disconnect', () => process.exit(0)); process.on('message', () => {});`);
        }
        return spawnScript(`
          process.on('disconnect', () => process.exit(0));
          process.on('message', (m) => {
            if (m.op === 'init') return process.send({ id: m.id, ok: true, result: { ok: true } });
            if (m.op === 'vad.create') return process.send({ id: m.id, ok: true, result: { ok: true } });
            if (m.op === 'vad.accept') process.exit(1);
            process.send({ id: m.id, ok: true, result: { ok: true } });
          });
        `);
      },
      { initTimeoutMs: 150 },
    );
    try {
      await expect(w.start()).rejects.toThrow(SpeechUnavailableError);
      expect(spawned).toBe(1);

      // Next call cleanly starts worker #2.
      const { generation: gen } = await w.requestWithGen('vad.create', { vad: 1, config: {} as never });
      expect(spawned).toBe(2);
      expect(w.isLive(gen)).toBe(true);

      // Crash worker #2 via vad.accept; generation bumps and isLive(gen) is false.
      await expect(w.requestOn(gen, 'vad.accept', { vad: 1, samples: new Float32Array(16) })).rejects.toThrow(
        WorkerCrashedError,
      );
      expect(w.isLive(gen)).toBe(false);

      // requestOn on stale gen rejects with StaleVadError and does NOT respawn worker #3.
      await expect(w.requestOn(gen, 'vad.free', { vad: 1 })).rejects.toThrow(StaleVadError);
      expect(spawned).toBe(2);
    } finally {
      await w.close();
    }
  });
});
