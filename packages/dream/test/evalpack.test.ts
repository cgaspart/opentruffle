import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVAL_METRICS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { checkEvalPack, verifyEvalPack } from '../src/index.js';
import { type Harness, harness, seedHistory } from './helpers.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** A built pack like scripts/build-evals-pack.py writes: one jsonl per metric plus anchors. */
function writePack(dir: string, o: { skip?: string[]; noCounts?: boolean } = {}): void {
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
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      schema_version: 1,
      seed: 1,
      metrics,
      anchors: { file: 'anchors.jsonl', ...(o.noCounts ? {} : { count: 1, sha256: sha(anchors) }) },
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
    expect(await verifyEvalPack(dir)).toMatchObject({ ok: true, verified: true });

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

  it('runs insights-only with the reason instead of stopping the engines for a doomed night', async () => {
    h = harness({ requireEvalPack: true });
    seedHistory(h);
    const st = h.dream.status();
    expect(st.mode).toBe('insights_only');
    expect(st.mode_reason).toMatch(/^The Dream eval pack is missing or damaged \(no eval pack at .*evals/);
    expect(st.mode_reason).toContain('sudo install.sh --redo evals');

    await h.dream.runNow();
    await h.dream.whenIdle();
    const d = h.dream.store.dreams()[0];
    expect(d?.status).toBe('skipped');
    expect(d?.error).toMatch(/eval pack is missing/);
    expect(h.trainer.calls).toHaveLength(0);
    expect(h.supervisor.calls).toHaveLength(0);
  });

  it('trains once the installer has put the pack in place', async () => {
    h = harness({ requireEvalPack: true });
    writePack(join(h.dataDir, 'evals'));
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
