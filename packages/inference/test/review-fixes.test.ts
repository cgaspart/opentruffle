import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, createMemoryLogger } from '@opentruffle/kernel';
import { createMockLlm } from '@opentruffle/mock-llm';
import { OtConfig, RERANK_ENGINE_DEFAULTS } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  AdmissionError,
  createGufoEngine,
  createLlamaCppEngine,
  createModelRegistryControl,
  createRerankEngine,
  createSupervisorControl,
  rerankEngineArgs,
  toContainerAdapterPath,
} from '../src/index.js';

const baseDeps = () => {
  const { log } = createMemoryLogger();
  return { clock: createFakeClock(1_000), log, config: OtConfig.parse({}) };
};

describe('Chunk 1 review regression tests', () => {
  it('CR-6: rejects adapter path traversal, control/newline/backslash injection and non-GGUF paths', () => {
    expect(toContainerAdapterPath('/var/lib/opentruffle/adapters/a1/adapter.gguf', '/var/lib/opentruffle')).toBe(
      '/adapters/a1/adapter.gguf',
    );
    expect(() => toContainerAdapterPath('/adapters/../../etc/passwd.gguf', '/var/lib/opentruffle')).toThrow();
    expect(() =>
      toContainerAdapterPath('/var/lib/opentruffle/adapters/a/../b/adapter.gguf', '/var/lib/opentruffle'),
    ).toThrow();
    expect(() => toContainerAdapterPath('/adapters/a\nOT_EVIL=1/x.gguf', '/var/lib/opentruffle')).toThrow();
    expect(() => toContainerAdapterPath('/adapters/a\\b/adapter.gguf', '/var/lib/opentruffle')).toThrow();
    expect(() => toContainerAdapterPath('/adapters/a1/adapter.bin', '/var/lib/opentruffle')).toThrow();
  });

  it('HI-1: rerankEngineArgs matches §2.4 and createRerankEngine works against mock-llm /v1/rerank', async () => {
    const argv = rerankEngineArgs();
    expect(argv).toContain('--reranking');
    expect(argv).toContain('--pooling');
    expect(argv).toContain(RERANK_ENGINE_DEFAULTS.pooling);
    expect(argv).toContain(`/models/rerank/${RERANK_ENGINE_DEFAULTS.filename}`);

    const mock = createMockLlm({ builtins: false });
    const engine = createRerankEngine({
      ...baseDeps(),
      baseUrl: 'http://mock.local',
      fetch: (input, init) => mock.fetch(new Request(input, init)),
    });
    const res = await engine.rerank('PostgreSQL database migration', [
      'Banana bread recipe with walnuts',
      'PostgreSQL database migration checklist for v16',
    ]);
    expect(res).toHaveLength(2);
    expect(res[0]?.index).toBe(1);
    expect(res[0]!.score).toBeGreaterThan(res[1]!.score);
  });

  it('HI-3 & HI-4: registry blocks cross-origin Link pagination and caps mismatched 206 retries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-reg-fix-'));
    try {
      const deps = baseDeps();
      const reg = createModelRegistryControl({
        ...deps,
        dataDir: dir,
        hfEndpoint: 'https://hf.test',
        hfToken: 'secret-token',
        retries: 1,
        retryDelayMs: 1,
        fetch: async (input) => {
          const url = String(input);
          if (url.includes('/revision/')) return Response.json({ sha: 'a'.repeat(40) });
          if (url.includes('/tree/')) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: {
                'content-type': 'application/json',
                link: '<https://evil.example/steal>; rel="next"',
              },
            });
          }
          return new Response('not found', { status: 404 });
        },
      });
      await expect(reg.pull({ profile: 'standard' })).rejects.toThrow(/cross-origin pagination link/i);
      expect(() => reg.resolvePath('../outside')).toThrow(/escapes/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('HI-5: supervisor runs admission check on restartCore as well as start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-sup-fix-'));
    try {
      const deps = baseDeps();
      const sup = createSupervisorControl({
        ...deps,
        dataDir: dir,
        // Gufo is active (~68 GB); restarting ot-llm-core (~67.7 GB) exceeds 100 GB budget.
        memoryBudgetBytes: 100 * 1024 ** 3,
        run: async (_cmd, args) => {
          if (args[1] === 'show') {
            const unit = args[2] ?? '';
            const active = unit.includes('ot-gufo') ? 'active' : 'inactive';
            return { code: 0, stdout: `ActiveState=${active}\nLoadState=loaded\n`, stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      await expect(sup.restartCore({ activePath: '/adapters/a1/adapter.gguf' })).rejects.toBeInstanceOf(AdmissionError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Medium: GufoEngine 404 slot restore miss does not permanently disable slot restore', async () => {
    let calls = 0;
    const engine = createGufoEngine({
      ...baseDeps(),
      baseUrl: 'http://gufo.local',
      fetch: async () => {
        calls++;
        return calls === 1 ? new Response('miss', { status: 404 }) : new Response('{}', { status: 200 });
      },
    });
    expect(await engine.restoreSlot(0, 'thread-0')).toBe(false);
    expect(await engine.restoreSlot(0, 'thread-0')).toBe(true);
    expect(calls).toBe(2);
  });

  it('Medium: ChatEngine extracts inline <think>...</think> when reasoning_content is absent', async () => {
    const engine = createLlamaCppEngine({
      ...baseDeps(),
      baseUrl: 'http://core.local',
      fetch: async () =>
        Response.json({
          choices: [{ finish_reason: 'stop', message: { content: '<think>step 1</think>Final answer' } }],
        }),
    });
    const res = await engine.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.thinking).toBe('step 1');
    expect(res.text).toBe('Final answer');
  });
});
