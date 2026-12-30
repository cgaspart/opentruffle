import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVAL_METRICS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBaseModel, checkEvalPack, isDesktopInstall, loadGenerationSuite, verifyEvalPack } from '../src/index.js';
import { type Harness, harness, seedHistory } from './helpers.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** A built pack like scripts/build-evals-pack.py writes: one jsonl per metric, anchors, generation suites. */
function writePack(
  dir: string,
  o: { skip?: string[]; noCounts?: boolean; noGeneration?: boolean; genCount?: number } = {},
): void {
  mkdirSync(dir, { recursive: true });
  const metrics: Record<string, unknown> = {};
  for (const name of EVAL_METRICS.likelihood) {
    if (o.skip?.includes(name)) continue;
    const body = `${JSON.stringify({ id: `${name}-0`, text: `item of ${name}` })}\n`;
    writeFileSync(join(dir, `${name}.jsonl`), body);
    metrics[name] = {
      kind: 'likelihood',
      task: 'text',
      measure: 'ppl',
      higher_is_better: false,
      n: 1,
      file: `${name}.jsonl`,
      ...(o.noCounts ? {} : { count: 1, sha256: sha(body) }),
    };
  }
  const anchors = `${JSON.stringify({ kind: 'anchor', source: 'bundled' })}\n`;
  writeFileSync(join(dir, 'anchors.jsonl'), anchors);
  const suites: Record<string, unknown> = {};
  if (!o.noGeneration) {
    mkdirSync(join(dir, 'generation'), { recursive: true });
    const count = o.genCount ?? 1;
    const items = {
      ifeval: Array.from({ length: count }, (_, idx) => ({
        kind: 'ifeval',
        id: `ifeval-${idx + 1}`,
        prompt: `Write a haiku in lowercase (${idx + 1}).`,
        checks: [{ type: 'lowercase' }],
      })),
      hermes_fc: Array.from({ length: count }, (_, idx) => ({
        kind: 'hermes_fc',
        id: `hermes_fc-${idx + 1}`,
        messages: [{ role: 'user', content: `Weather in Oslo (${idx + 1})?` }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Weather',
              parameters: { type: 'object', properties: { city: { type: 'string' } } },
            },
          },
        ],
        expect: { name: 'get_weather', args: { city: 'Oslo' } },
      })),
    };
    for (const [name, list] of Object.entries(items)) {
      const body = `${list.map((it) => JSON.stringify(it)).join('\n')}\n`;
      writeFileSync(join(dir, 'generation', `${name}.jsonl`), body);
      suites[name] = {
        kind: 'generation',
        n: count,
        file: `generation/${name}.jsonl`,
        ...(o.noCounts ? {} : { count, sha256: sha(body) }),
      };
    }
  }
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      schema_version: 1,
      seed: 1,
      metrics,
      anchors: { file: 'anchors.jsonl', ...(o.noCounts ? {} : { count: 1, sha256: sha(anchors) }) },
      ...(o.noGeneration ? {} : { generation: { suites } }),
    }),
  );
}

describe('eval pack check (§4.7.5)', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('accepts a built pack and verifies every file against its sha256', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ot-evals-'));
    writePack(dir);
    const quick = checkEvalPack(dir);
    expect(quick).toMatchObject({ ok: true, anchors: true, problems: [], verified: false });
    expect(quick.metrics).toEqual([...EVAL_METRICS.likelihood]);
    expect(quick.generation).toEqual(['ifeval', 'hermes_fc']);
    expect(await verifyEvalPack(dir)).toMatchObject({ ok: true, verified: true });
    // The orchestrator's generation evals come from the pack, not the built-in development suites.
    const suite = loadGenerationSuite(dir);
    expect(suite.ifeval.map((i) => i.id)).toEqual(['ifeval-1']);
    expect(suite.hermes_fc.map((i) => i.id)).toEqual(['hermes_fc-1']);

    // A tampered generation suite fails verification.
    writeFileSync(join(dir, 'generation', 'ifeval.jsonl'), '{"id":"x"}\n');
    const g = await verifyEvalPack(dir);
    expect(g.ok).toBe(false);
    expect(g.problems).toEqual([expect.stringMatching(/^generation\.ifeval: .*does not match its sha256/)]);
    expect(g.generation).toEqual(['hermes_fc']);
    writePack(dir);

    // A file changed after the build passes the quick check but not verification.
    writeFileSync(join(dir, 'mmlu_pro.jsonl'), '{"id":"x"}\n');
    expect(checkEvalPack(dir).ok).toBe(true);
    const v = await verifyEvalPack(dir);
    expect(v.ok).toBe(false);
    expect(v.problems[0]).toMatch(/^mmlu_pro: .*does not match its sha256/);
    expect(v.metrics).not.toContain('mmlu_pro');
  });

  it('reports an empty directory, missing metrics and an unbuilt source manifest', () => {
    dir = mkdtempSync(join(tmpdir(), 'ot-evals-'));
    expect(checkEvalPack(dir)).toMatchObject({
      ok: false,
      problems: [`no eval pack at ${dir} (manifest.json is missing)`],
    });

    writePack(dir, { skip: ['flores_ppl'] });
    rmSync(join(dir, 'gsm8k_gold_ll.jsonl'));
    expect(checkEvalPack(dir).problems).toEqual([
      'gsm8k_gold_ll: gsm8k_gold_ll.jsonl is missing',
      'flores_ppl: not in the pack',
    ]);

    // evals/manifest.json copied as is: no counts or hashes.
    rmSync(dir, { recursive: true });
    writePack(dir, { noCounts: true });
    const st = checkEvalPack(dir);
    expect(st.ok).toBe(false);
    expect(st.problems).toHaveLength(5);
    expect(st.problems[0]).toMatch(/not a built pack/);
    expect(st.problems.at(-1)).toMatch(/^and \d+ more$/);
  });

  it('requires the generation suites (IFEval, Hermes FC)', () => {
    dir = mkdtempSync(join(tmpdir(), 'ot-evals-'));
    writePack(dir, { noGeneration: true });
    expect(checkEvalPack(dir)).toMatchObject({
      ok: false,
      generation: [],
      problems: ['generation.ifeval: not in the pack', 'generation.hermes_fc: not in the pack'],
    });
    rmSync(dir, { recursive: true });
    writePack(dir);
    rmSync(join(dir, 'generation', 'hermes_fc.jsonl'));
    expect(checkEvalPack(dir).problems).toEqual(['generation.hermes_fc: generation/hermes_fc.jsonl is missing']);
  });

  it('refuses file names that leave the pack directory', () => {
    dir = mkdtempSync(join(tmpdir(), 'ot-evals-'));
    writePack(dir);
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    m.metrics.wikitext_ppl.file = '../../etc/passwd';
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
    expect(checkEvalPack(dir).problems).toEqual(['wikitext_ppl: invalid file name "../../etc/passwd"']);
  });
});

describe('Dream without the eval pack (L12, L18)', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
  });

  it('stays insights-only when opentruffle does not manage the engines, whatever the pack', async () => {
    h = harness({ requireEvalPack: true });
    seedHistory(h);
    writePack(h.dream.ctx.paths.evals);
    expect(h.dream.status().mode).toBe('weights');
    h.dream.ctx.config.engines.supervisor = 'none';
    const st = h.dream.status();
    expect(st.mode).toBe('insights_only');
    expect(st.mode_reason).toMatch(/engines run outside opentruffle/);
    expect(st.mode_reason).not.toContain('install.sh');

    await h.dream.runNow();
    await h.dream.whenIdle();
    expect(h.dream.store.dreams()[0]?.status).toBe('skipped');
    expect(h.trainer.calls).toHaveLength(0);
    expect(h.supervisor.calls).toHaveLength(0);
  });

  it('runs insights-only with the reason instead of stopping the engines for a doomed night', async () => {
    h = harness({ requireEvalPack: true });
    seedHistory(h);
    const st = h.dream.status();
    expect(st.mode).toBe('insights_only');
    expect(st.mode_reason).toMatch(/^The Dream eval pack is missing or damaged \(no eval pack at .*evals/);
    expect(st.mode_reason).toContain('sudo /opt/opentruffle/current/deploy/install.sh --redo evals');
    expect(st.mode_reason).not.toContain('sudo install.sh --redo evals');

    // Local desktop installs get the non-root `./install.sh dream` repair hint instead of appliance sudo.
    h.dream.ctx.config.dev = true;
    const desktopSt = h.dream.status();
    expect(desktopSt.mode).toBe('insights_only');
    expect(desktopSt.mode_reason).toContain('./install.sh dream');
    expect(desktopSt.mode_reason).not.toContain('sudo');
    expect(isDesktopInstall({ data_dir: '/var/lib/opentruffle', dev: false }, {})).toBe(false);
    expect(
      isDesktopInstall(
        { data_dir: '/var/lib/opentruffle', dev: false },
        { OT_UPDATE_UNIT: 'user:opentruffle-local-update.service' },
      ),
    ).toBe(true);

    await h.dream.runNow();
    await h.dream.whenIdle();
    const d = h.dream.store.dreams()[0];
    expect(d?.status).toBe('skipped');
    expect(d?.error).toMatch(/eval pack is missing/);
    expect(h.trainer.calls).toHaveLength(0);
    expect(h.supervisor.calls).toHaveLength(0);
  });

  it('checks the bf16 training checkpoint before reporting weights mode or stopping engines', async () => {
    h = harness({ requireEvalPack: true, requireBaseModel: true });
    h.dream.ctx.config.dev = true;
    writePack(join(h.dataDir, 'evals'), { genCount: 5 });

    // Eval pack is present, but bf16 base checkpoint is missing: stays insights-only with desktop hint.
    const missing = h.dream.status();
    expect(missing.mode).toBe('insights_only');
    expect(missing.mode_reason).toMatch(/training checkpoint is missing or incomplete/);
    expect(missing.mode_reason).toContain('./install.sh dream');

    // Doctor fails before touching the inference engines.
    const docMissing = await h.dream.doctor();
    expect(docMissing).toMatchObject({ ok: false, mode: 'insights_only' });
    expect(h.supervisor.calls).toHaveLength(0);

    // Incomplete sharded checkpoint (index lists 2 shards, only 1 on disk) is caught too.
    const baseDir = h.dream.ctx.paths.baseModel;
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(baseDir, 'config.json'), '{"model_type":"qwen4"}');
    writeFileSync(
      join(baseDir, 'model.safetensors.index.json'),
      JSON.stringify({ weight_map: { a: 'model-00001-of-00002.safetensors', b: 'model-00002-of-00002.safetensors' } }),
    );
    writeFileSync(join(baseDir, 'model-00001-of-00002.safetensors'), 'shard1');
    const partial = checkBaseModel(baseDir);
    expect(partial.ok).toBe(false);
    expect(partial.problems[0]).toContain('missing 1 of 2 weight shards');
    expect(h.dream.status().mode).toBe('insights_only');

    // Once all shards are present, running doctor passes and switches Dream back to weights mode.
    writeFileSync(join(baseDir, 'model-00002-of-00002.safetensors'), 'shard2');
    expect(checkBaseModel(baseDir).ok).toBe(true);
    h.trainer.doctorResult = { ok: true, served: true };
    const docOk = await h.dream.doctor();
    expect(docOk).toMatchObject({ ok: true, mode: 'weights' });
    expect(h.dream.status()).toMatchObject({ mode: 'weights', mode_reason: null });
  });

  it('trains once the installer has put the pack in place', async () => {
    h = harness({ requireEvalPack: true });
    writePack(join(h.dataDir, 'evals'), { genCount: 5 });
    expect(h.dream.status()).toMatchObject({ mode: 'weights', mode_reason: null });
    seedHistory(h);
    await h.dream.runNow();
    await h.dream.whenIdle();
    expect(h.dream.store.dreams()[0]?.status).toBe('promoted');
    expect(h.trainer.calls).toHaveLength(1);
  });

  it('fails the smoke test before touching the engines when the pack is missing or damaged', async () => {
    h = harness({ requireEvalPack: true });
    h.trainer.doctorResult = { ok: true, served: true };
    const out = await h.dream.doctor();
    expect(out.ok).toBe(false);
    expect(out.mode).toBe('insights_only');
    expect(out.reason).toMatch(/eval pack is missing or damaged/);
    expect(h.supervisor.calls).toHaveLength(0);
    expect(h.settings.get('dream')).toMatchObject({ mode: 'insights_only', mode_reason: out.reason });

    // A pack whose file no longer matches its hash fails the doctor's full verification.
    const evals = join(h.dataDir, 'evals');
    writePack(evals);
    writeFileSync(join(evals, 'hellaswag.jsonl'), 'tampered\n');
    const tampered = await h.dream.doctor();
    expect(tampered.reason).toMatch(/hellaswag: .*does not match its sha256/);

    writePack(evals);
    const fixed = await h.dream.doctor();
    expect(fixed).toMatchObject({ ok: true, mode: 'weights' });
    expect(h.dream.status().mode).toBe('weights');
  });
});
