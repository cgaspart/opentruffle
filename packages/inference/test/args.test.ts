import { CORE_ENGINE_DEFAULTS } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  coreEngineArgs,
  coreModelFiles,
  embedEngineArgs,
  firstGgufSplit,
  gufoEnv,
  initialAdapterScales,
  loraArgs,
  modelSourcesFor,
  PROFILES,
  shellJoin,
  shellSplit,
  toContainerAdapterPath,
} from '../src/index.js';

/** §2.4 verbatim (minus the binary name and ${OT_LORA_ARGS}). */
const SPEC_CORE = `
  --host 0.0.0.0 --port 7301 --alias core \\
  -m /models/core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf \\
  --mmproj /models/core/Qwen4-35B-A3B/mmproj-BF16.gguf \\
  -ot per_layer_token_embd=CPU \\
  -ngl 999 -fa on --load-mode none --jinja \\
  -c 524288 -np 4 \\
  -b 2048 -ub 2048 \\
  --spec-type draft-mtp --spec-draft-n-max 2 \\
  --cache-reuse 256 \\
  --slot-save-path /cache/slots \\
  --reasoning-format deepseek \\
  --metrics --slots`;

const SPEC_EMBED = `--host 0.0.0.0 --port 7302 --alias embed \\
  -m /models/embed/harrier-oss-v1-0.6b.Q8_0.gguf \\
  --embedding --pooling last -ngl 999 -fa on \\
  -c 32768 -np 4 -b 8192 -ub 8192`;

const words = (s: string) => s.replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean);

describe('engine launch arguments (§2.4)', () => {
  it('core args are exactly the §2.4 flags', () => {
    const files = coreModelFiles(null, 'standard');
    const args = coreEngineArgs({ modelPath: `/models/${files.model}`, mmprojPath: `/models/${files.mmproj}` });
    expect(args).toEqual(words(SPEC_CORE));
  });

  it('core args append OT_LORA_ARGS and honour the reduced context', () => {
    const lora = loraArgs(
      {
        activePath: '/var/lib/opentruffle/adapters/A1/adapter.gguf',
        previousPath: '/var/lib/opentruffle/adapters/A0/adapter.gguf',
      },
      '/var/lib/opentruffle',
    );
    expect(lora).toEqual([
      '--lora',
      '/adapters/A1/adapter.gguf',
      '--lora',
      '/adapters/A0/adapter.gguf',
      '--lora-init-without-apply',
    ]);
    const args = coreEngineArgs({
      modelPath: '/models/m.gguf',
      mmprojPath: '/models/p.gguf',
      ctxTotal: CORE_ENGINE_DEFAULTS.ctxTotalReduced,
      lora,
    });
    expect(args.slice(-5)).toEqual(lora);
    expect(args[args.indexOf('-c') + 1]).toBe('393216');
  });

  it('embed args are exactly the §2.4 flags', () => {
    expect(embedEngineArgs()).toEqual(words(SPEC_EMBED));
  });

  it('LoRA helpers: empty until promoted, scales, path mapping', () => {
    expect(loraArgs({}, '/d')).toEqual([]);
    expect(initialAdapterScales({ activePath: 'a', previousPath: 'b' })).toEqual([
      { id: 0, scale: 1 },
      { id: 1, scale: 0 },
    ]);
    expect(initialAdapterScales({ activePath: 'a', previousPath: 'b', candidatePath: 'c' })).toEqual([
      { id: 0, scale: 1 },
      { id: 1, scale: 0 },
      { id: 2, scale: 0 },
    ]);
    expect(toContainerAdapterPath('/adapters/x/adapter.gguf', '/d')).toBe('/adapters/x/adapter.gguf');
    expect(() => toContainerAdapterPath('/tmp/evil.gguf', '/var/lib/opentruffle')).toThrow(/not mounted/);
  });

  it('shell quoting round-trips', () => {
    const args = ['--a', 'b c', "it's", '/x/y.gguf', 'k=v'];
    expect(shellSplit(shellJoin(args))).toEqual(args);
    expect(shellJoin(['-m', '/models/a.gguf'])).toBe('-m /models/a.gguf');
    expect(shellSplit('')).toEqual([]);
  });

  it('Gufo environment per profile', () => {
    expect(gufoEnv('turbo')).toEqual({
      OT_GUFO_MODEL: 'qwen4-35b-a3b',
      OT_GUFO_HOST: '0.0.0.0',
      OT_GUFO_PORT: '7303',
      OT_GUFO_SLOTS: '4',
      OT_GUFO_CONTEXT: '131072',
    });
    expect(gufoEnv('max').OT_GUFO_MODEL).toBe('qwen3.8-flash-next');
    expect(() => gufoEnv('standard')).toThrow();
  });
});

describe('profiles', () => {
  it('describe units, engines and Dream capability', () => {
    expect(PROFILES.standard).toMatchObject({ engine: 'llamacpp', dreamWeights: true, coreQuant: 'UD-Q6_K_XL' });
    expect(PROFILES.lean.coreQuant).toBe('UD-Q4_K_XL');
    expect(PROFILES.turbo).toMatchObject({ engine: 'gufo', chatUnit: 'ot-gufo', dreamWeights: true });
    expect(PROFILES.max).toMatchObject({ engine: 'gufo', chatUnit: 'ot-gufo', dreamWeights: false });
    expect(PROFILES.max.units).toEqual(['ot-gufo', 'ot-llm-embed']);
  });

  it('list the §2.5 model files per profile', () => {
    const std = modelSourcesFor('standard');
    expect(std.map((s) => s.role)).toEqual(['core', 'mmproj', 'embed', 'stt', 'vad', 'tts']);
    expect(std[0]).toMatchObject({ repo: 'unsloth/Qwen4-35B-A3B-GGUF', include: ['UD-Q6_K_XL/*.gguf'] });
    expect(modelSourcesFor('lean')[0]).toMatchObject({ include: ['UD-Q4_K_XL/*.gguf'] });
    expect(modelSourcesFor('standard', { includeDreamBase: true }).at(-1)).toMatchObject({
      role: 'core_hf',
      repo: 'Qwen/Qwen4-35B-A3B',
      // Qwen4's fast tokenizer and chat template.
      include: expect.arrayContaining(['tokenizer-compat/*']),
    });
    // Turbo pulls the Qwen4 DFlash2 drafter and supports the Dream base; max does not.
    expect(
      modelSourcesFor('turbo').some((s) => s.kind === 'hf' && s.repo === 'gufo-org/Qwen4-35B-A3B-DFlash2-GGUF'),
    ).toBe(true);
    expect(modelSourcesFor('turbo', { includeDreamBase: true }).some((s) => s.role === 'core_hf')).toBe(true);
    expect(modelSourcesFor('max', { includeDreamBase: true }).some((s) => s.role === 'core_hf')).toBe(false);
    expect(modelSourcesFor('max').map((s) => s.role)).toContain('max');
    expect(modelSourcesFor('standard', { revisions: { 'unsloth/Qwen4-35B-A3B-GGUF': 'abc' } })[0]).toMatchObject({
      revision: 'abc',
    });
    // Release-pinned commits by default; `track` follows main for an explicit update.
    for (const src of modelSourcesFor('max', { includeDreamBase: true }).concat(
      modelSourcesFor('standard', { includeDreamBase: true }),
    )) {
      if (src.kind === 'hf') expect(src.revision).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(modelSourcesFor('standard', { track: true })[0]).toMatchObject({ revision: 'main' });
    // max downloads Gufo's flash-next-q4 package, not the raw bf16 checkpoint.
    const max = modelSourcesFor('max').filter((src) => src.role === 'max');
    expect(max).toMatchObject([
      { repo: 'unsloth/Qwen3.8-Flash-Next-GGUF', include: ['UD-Q4_K_XL/*.gguf', 'mmproj-BF16.gguf'] },
      { repo: 'incoai/Qwen3.8-Flash-Next-DFlash2-GGUF', include: ['Qwen3.8-Flash-Next-DFlash2-Q4_K_M.gguf'] },
    ]);
    expect(modelSourcesFor('max').some((src) => src.role === 'core')).toBe(false);
  });

  it('finds the first GGUF split from the manifest', () => {
    expect(firstGgufSplit(['a/x-00002-of-00003.gguf', 'a/x-00001-of-00003.gguf', 'a/x-00003-of-00003.gguf'])).toBe(
      'a/x-00001-of-00003.gguf',
    );
    expect(firstGgufSplit(['a/single.gguf'])).toBe('a/single.gguf');
    const m = {
      version: 1 as const,
      profile: 'lean' as const,
      updated_at: 0,
      files: [
        {
          role: 'core' as const,
          repo: 'r',
          revision: 'x',
          path: 'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00003.gguf',
          local_path: 'core/Qwen4-35B-A3B/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00003.gguf',
          sha256: 'a'.repeat(64),
          bytes: 1,
        },
      ],
    };
    expect(coreModelFiles(m, 'lean').model).toBe(
      'core/Qwen4-35B-A3B/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00003.gguf',
    );
  });
});
