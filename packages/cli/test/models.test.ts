import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelManifest, PullProgress } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { RegistryFactory, RegistryLike } from '../src/commands/models.js';
import { EXIT } from '../src/exit.js';
import { ot, type TestEnv, testEnv } from './helpers.js';

let t: TestEnv | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

function fakeRegistry(o: { fail?: Error; hang?: boolean } = {}) {
  const pulls: { profile: string; includeDreamBase?: boolean; update?: boolean }[] = [];
  let manifest: ModelManifest | null = null;
  const registry: RegistryLike = {
    modelsDir: '/var/lib/opentruffle/models',
    manifest: () => manifest,
    async pull(p, onProgress) {
      pulls.push({
        profile: p.profile,
        includeDreamBase: p.includeDreamBase,
        update: p.update,
        ...(p.only ? { only: p.only } : {}),
      });
      const file = 'core/Q4_K_M/model.gguf';
      const step = (x: Partial<PullProgress>) =>
        onProgress?.({ file, bytes_done: 0, bytes_total: 100, phase: 'resolving', ...x });
      step({ phase: 'resolving' });
      step({ phase: 'downloading', bytes_done: 50 });
      if (o.hang) {
        await new Promise((_, reject) =>
          p.signal?.addEventListener('abort', () => reject(p.signal!.reason), { once: true }),
        );
      }
      if (o.fail) throw o.fail;
      step({ phase: 'verifying', bytes_done: 100 });
      step({ phase: 'done', bytes_done: 100 });
      manifest = {
        version: 1,
        profile: p.profile as ModelManifest['profile'],
        updated_at: 1,
        files: [
          {
            role: 'core',
            repo: 'org/model',
            revision: 'abc123',
            path: 'model.gguf',
            local_path: file,
            sha256: 'x',
            bytes: 100,
          },
        ],
      };
      return manifest;
    },
    verify: async () => ({ ok: true, problems: [] }),
  };
  const factory: RegistryFactory = async () => registry;
  return { factory, pulls };
}

describe('ot models pull', () => {
  it('pulls the requested profile and reports the manifest', async () => {
    const reg = fakeRegistry();
    t = testEnv({ hooks: { modelRegistry: reg.factory } });
    const r = await ot(t, 'models', 'pull', '--profile', 'lean', '--include-dream-base', '--json');
    expect(r.code).toBe(EXIT.ok);
    expect(reg.pulls).toEqual([{ profile: 'lean', includeDreamBase: true, update: undefined }]);
    expect(r.json()).toMatchObject({ ok: true, profile: 'lean', files: 1, bytes: 100 });
  });

  it('pulls only some roles with --only, rejecting unknown ones', async () => {
    const reg = fakeRegistry();
    t = testEnv({ hooks: { modelRegistry: reg.factory } });
    const r = await ot(t, 'models', 'pull', '--only', 'stt,vad, tts');
    expect(r.code).toBe(EXIT.ok);
    expect(reg.pulls[0]).toMatchObject({ only: ['stt', 'vad', 'tts'] });
    expect((await ot(t, 'models', 'pull', '--only', 'voice')).code).toBe(EXIT.usage);
  });

  it('defaults to the active profile from engines/profile', async () => {
    const reg = fakeRegistry();
    t = testEnv({ hooks: { modelRegistry: reg.factory } });
    mkdirSync(join(t.dir, 'data', 'engines'), { recursive: true });
    writeFileSync(join(t.dir, 'data', 'engines', 'profile'), 'turbo\n');
    const r = await ot(t, 'models', 'pull');
    expect(r.code).toBe(0);
    expect(reg.pulls[0]!.profile).toBe('turbo');
    expect(r.err).toMatch(/core\/Q4_K_M\/model\.gguf/);
    expect(r.out).toMatch(/ready/);
  });

  it('refuses while air-gap mode is on', async () => {
    const reg = fakeRegistry();
    t = testEnv({ hooks: { modelRegistry: reg.factory } });
    writeFileSync(join(t.dir, 'data', 'airgap.on'), '');
    const r = await ot(t, 'models', 'pull', '--profile', 'standard');
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toMatch(/air-gap/);
    expect(reg.pulls).toHaveLength(0);
  });

  it('rejects an unknown profile (exit 2) and reports failures (exit 1)', async () => {
    t = testEnv({ hooks: { modelRegistry: fakeRegistry({ fail: new Error('sha256 mismatch') }).factory } });
    expect((await ot(t, 'models', 'pull', '--profile', 'huge')).code).toBe(EXIT.usage);
    const r = await ot(t, 'models', 'pull', '--profile', 'standard');
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toMatch(/sha256 mismatch/);
  });

  it('exits 130 on Ctrl-C, telling how to resume', async () => {
    t = testEnv({ hooks: { modelRegistry: fakeRegistry({ hang: true }).factory } });
    const pending = ot(t, 'models', 'pull', '--profile', 'standard');
    await new Promise((r) => setTimeout(r, 50));
    expect(t.deps.interrupts.fire()).toBe(true);
    const r = await pending;
    expect(r.code).toBe(EXIT.interrupted);
    expect(r.err).toMatch(/resume/);
  });

  it('lists the manifest after a pull', async () => {
    const reg = fakeRegistry();
    t = testEnv({ hooks: { modelRegistry: reg.factory } });
    await ot(t, 'models', 'pull', '--profile', 'max');
    const r = await ot(t, 'models', 'list', '--json');
    expect(r.json()).toMatchObject({ profile: 'max', files: 1 });
  });
});
