import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createFakeClock, createMemoryLogger } from '@opentruffle/kernel';
import type { EvalResult } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  adapterIdOfPath,
  aggregate,
  BASE_GREY,
  buildResult,
  buildTrainerConfig,
  builtinHermesFcSuite,
  builtinIfevalSuite,
  checkFunctionCall,
  checkIfeval,
  createContainerTrainer,
  createIdleTracker,
  decide,
  derivePalette,
  dreamPaths,
  dreamWindow,
  expectedMetrics,
  extractTerms,
  judge,
  lintLesson,
  loadOrder,
  mixHex,
  overlap6,
  PALETTE_SIZE,
  pairedBootstrapSE,
  parseTrainerLine,
  readTrainerOutputs,
  regressionDelta,
  scalesFor,
  splitForDay,
  type TermIndex,
  zonedTime,
} from '../src/index.js';
import { completionTokens, estimateTokens } from '../src/util.js';

// ---------------------------------------------------------------------------
// lint
// ---------------------------------------------------------------------------

describe('token estimate', () => {
  it('counts CJK and other non-Latin text the way the agent does, not as four characters per token', () => {
    expect(estimateTokens('lorem ipsum dolor sit amet')).toBe(7);
    expect(estimateTokens('今天的会议改到下午三点'.repeat(100))).toBe(1100);
    expect(estimateTokens('안녕하세요'.repeat(10))).toBe(50);
    expect(estimateTokens('Привет'.repeat(10))).toBe(30);
    expect(estimateTokens(null)).toBe(0);
    expect(estimateTokens(undefined)).toBe(0);
    // What the trainer is budgeted for: a Chinese completion is not a quarter of its size.
    expect(completionTokens({ role: 'assistant', content: '好的，我明天上午十点提醒你。' })).toBe(14);
  });
});

describe('lint', () => {
  const none: TermIndex = { seenBy: () => false, seenAfter: () => false };

  it('measures 6-gram overlap with the completion', () => {
    const completion =
      'Sure, here is the plan: wake up at seven, run for thirty minutes, then shower and eat breakfast.';
    expect(overlap6('wake up at seven, run for thirty minutes', completion)).toBe(1);
    expect(overlap6('When the user asks for a plan, keep it short.', completion)).toBe(0);
    // Partial: 3 of 4 lesson 6-grams shared.
    expect(overlap6('run for thirty minutes then shower and eat lunch', completion)).toBeCloseTo(0.75);
    // Shorter than six words: compared as a whole.
    expect(overlap6('run for thirty minutes', completion)).toBe(1);
    expect(overlap6('run for forty minutes', completion)).toBe(0);
    expect(overlap6('', completion)).toBe(0);
  });

  it('extracts capitalised spans and numbers, not sentence starters', () => {
    expect(extractTerms('When the user mentions Anna Schmidt, ask about the Berlin office.').sort()).toEqual([
      'Anna Schmidt',
      'Berlin',
    ]);
    expect(extractTerms('Always confirm meetings before 3:30 on 2026-12-08.').sort()).toEqual(['2026-12-08', '3:30']);
    expect(extractTerms("Use Bob's nickname.")).toEqual(['Bob']);
  });

  it('rejects facts first seen after the moment, overlap above 0.15 and long lessons', () => {
    const index: TermIndex = {
      seenBy: (t) => t === 'Anna',
      seenAfter: (t) => t === 'Zanzibar' || t === 'Anna',
    };
    const ok = lintLesson({ text: 'When Anna asks for a plan, keep it short.', completion: 'x', momentAt: 0 }, index);
    expect(ok).toEqual({ ok: true, overlap6: 0, post_moment_hits: [], too_long: false, reasons: [] });
    const future = lintLesson({ text: 'Suggest Zanzibar for holidays.', completion: 'x', momentAt: 0 }, index);
    expect(future.ok).toBe(false);
    expect(future.post_moment_hits).toEqual(['Zanzibar']);
    const long = lintLesson({ text: `Keep it short. ${'very '.repeat(150)}`, completion: '', momentAt: 0 }, none);
    expect(long.too_long).toBe(true);
    expect(long.ok).toBe(false);
    const copy = lintLesson(
      {
        text: 'here is the plan: wake up at seven',
        completion: 'Sure, here is the plan: wake up at seven.',
        momentAt: 0,
      },
      none,
    );
    expect(copy.ok).toBe(false);
    expect(copy.reasons[0]).toMatch(/6-gram overlap/);
    expect(lintLesson({ text: '  ', completion: '', momentAt: 0 }, none).reasons).toEqual(['empty lesson']);
  });
});

// ---------------------------------------------------------------------------
// gate
// ---------------------------------------------------------------------------

const r = (o: Partial<EvalResult> & Pick<EvalResult, 'metric' | 'candidate' | 'best'>): EvalResult => ({
  kind: 'likelihood',
  measure: 'ppl',
  higher_is_better: false,
  se: 0.01,
  delta: o.candidate - o.best,
  regressed: false,
  improved: false,
  n: 100,
  ...o,
});

describe('gate', () => {
  it('uses the spec deltas', () => {
    expect(regressionDelta('ppl', 10)).toBeCloseTo(0.15);
    expect(regressionDelta('accuracy', 60)).toBe(1);
    expect(regressionDelta('generation', 60)).toBe(2);
    expect(regressionDelta('margin', 1)).toBe(0);
    // ppl +1.4 % with tiny SE: within δ.
    expect(judge('ppl', false, 10.14, 10, 0.001).regressed).toBe(false);
    expect(judge('ppl', false, 10.16, 10, 0.001).regressed).toBe(true);
    // accuracy −1.5 pt but SE 1: 2·SE dominates.
    expect(judge('accuracy', true, 58.5, 60, 1).regressed).toBe(false);
    expect(judge('accuracy', true, 57.9, 60, 1).regressed).toBe(true);
    expect(judge('margin', true, 0.5, 0.2, 0.1)).toEqual({ regressed: false, improved: true });
    expect(judge('margin', true, 0.35, 0.2, 0.1)).toEqual({ regressed: false, improved: false });
  });

  it('aggregates like the trainer', () => {
    expect(aggregate('ppl', [-2, -2], [2, 2])).toBeCloseTo(Math.E);
    expect(aggregate('accuracy', [1, 0, 1, 1], [1, 1, 1, 1])).toBe(75);
    expect(aggregate('margin', [1, 3], [2, 2])).toBe(1);
    expect(aggregate('margin', [], [])).toBeNaN();
  });

  it('computes a paired bootstrap SE that is deterministic and correct in scale', () => {
    const n = 400;
    const ones = Array.from({ length: n }, () => 1);
    // Candidate wins on 10 % of items, best on none: delta 10 pt, SE ≈ sqrt(p(1−p)/n)·100 = 1.5.
    const cand = { num: Array.from({ length: n }, (_, i) => (i % 10 === 0 ? 1 : 0)), den: ones };
    const best = { num: Array.from({ length: n }, () => 0), den: ones };
    const se = pairedBootstrapSE('accuracy', cand, best, { seed: 7 });
    expect(se).toBeGreaterThan(1.2);
    expect(se).toBeLessThan(1.8);
    expect(pairedBootstrapSE('accuracy', cand, best, { seed: 7 })).toBe(se);
    // Identical configurations: zero noise.
    expect(pairedBootstrapSE('accuracy', cand, cand)).toBe(0);
    // Pairing removes shared item difficulty: same per-item outcome → SE 0 even with varied items.
    expect(pairedBootstrapSE('accuracy', { num: [1, 0], den: [1, 1] }, { num: [1, 0], den: [1, 1] })).toBe(0);
    expect(() => pairedBootstrapSE('accuracy', cand, { num: [1], den: [1] })).toThrow(RangeError);
    expect(pairedBootstrapSE('accuracy', { num: [1], den: [1] }, { num: [0], den: [1] })).toBe(0);
  });

  it('builds generation results and ignores tiny samples', () => {
    const res = buildResult({
      metric: 'ifeval',
      kind: 'generation',
      measure: 'generation',
      higherIsBetter: true,
      candidate: { num: Array(50).fill(0), den: Array(50).fill(1) },
      best: { num: Array(50).fill(1), den: Array(50).fill(1) },
    });
    expect(res).toMatchObject({ candidate: 0, best: 100, delta: -100, regressed: true, n: 50 });
    const tiny = buildResult({
      metric: 'ifeval',
      kind: 'generation',
      measure: 'generation',
      higherIsBetter: true,
      candidate: { num: [0, 0], den: [1, 1] },
      best: { num: [1, 1], den: [1, 1] },
    });
    expect(tiny.regressed).toBe(false);
  });

  it('promotes only with a personalization gain and no regression or missing metric', () => {
    const expected = ['wikitext_ppl', 'gold_ppl'];
    const base = r({ metric: 'wikitext_ppl', candidate: 8.01, best: 8 });
    const gain = r({ metric: 'gold_ppl', kind: 'personalization', candidate: 4.5, best: 5, se: 0.05 });
    const promote = decide({ results: [base, gain], expected });
    expect(promote.decision).toBe('promote');
    expect(promote.reasons).toEqual(['gold_ppl improved: 5.00 → 4.50 (> 2·SE = 0.100)']);
    expect(promote.results.find((x) => x.metric === 'gold_ppl')?.improved).toBe(true);

    const missing = decide({ results: [gain], expected });
    expect(missing.decision).toBe('reject');
    expect(missing.reasons[0]).toBe('missing metric wikitext_ppl: the candidate could not be checked');

    const regress = decide({ results: [r({ metric: 'wikitext_ppl', candidate: 8.5, best: 8 }), gain], expected });
    expect(regress.decision).toBe('reject');
    expect(regress.reasons[0]).toMatch(/^wikitext_ppl regressed: 8.00 → 8.50/);

    const flat = decide({
      results: [base, r({ metric: 'gold_ppl', kind: 'personalization', candidate: 4.95, best: 5, se: 0.05 })],
      expected,
    });
    expect(flat.reasons).toEqual(['no personalization metric improved beyond 2·SE']);

    const nan = decide({ results: [r({ metric: 'wikitext_ppl', candidate: Number.NaN, best: 8 }), gain], expected });
    expect(nan.decision).toBe('reject');
    expect(nan.reasons[0]).toMatch(/not finite/);

    // A trainer-flagged regression counts even when the numbers look fine.
    const flagged = decide({ results: [{ ...base, regressed: true }, gain], expected });
    expect(flagged.decision).toBe('reject');

    // A non-personalization improvement never promotes.
    const generic = decide({
      results: [r({ metric: 'wikitext_ppl', candidate: 7, best: 8 }), { ...gain, candidate: 5 }],
      expected,
    });
    expect(generic.decision).toBe('reject');
  });

  it('expects 15 likelihood + 2 generation + the personalization metrics', () => {
    const all = expectedMetrics({ personalization: ['authorship_margin'] });
    expect(all).toHaveLength(18);
    expect(all).toContain('ifeval');
    expect(all).toContain('hermes_fc');
    expect(all.at(-1)).toBe('authorship_margin');
  });
});

// ---------------------------------------------------------------------------
// idle + window
// ---------------------------------------------------------------------------

describe('dream window', () => {
  const at = (iso: string) => Date.parse(iso);

  it('handles windows that cross midnight; the night is the start date', () => {
    const w: [string, string] = ['23:00', '05:00'];
    const inside = dreamWindow(at('2026-12-09T02:00:00Z'), w, 'UTC');
    expect(inside.current).toEqual({
      night: '2026-12-08',
      start: at('2026-12-08T23:00:00Z'),
      end: at('2026-12-09T05:00:00Z'),
    });
    expect(inside.next.night).toBe('2026-12-09');
    const before = dreamWindow(at('2026-12-09T22:00:00Z'), w, 'UTC');
    expect(before.current).toBeNull();
    expect(before.next.start).toBe(at('2026-12-09T23:00:00Z'));
  });

  it('follows the user timezone, including DST', () => {
    const w: [string, string] = ['01:00', '07:00'];
    // Paris is UTC+1 in December: 01:00 local = 00:00 UTC.
    const paris = dreamWindow(at('2026-12-09T00:30:00Z'), w, 'Europe/Paris');
    expect(paris.current?.night).toBe('2026-12-09');
    expect(paris.current?.start).toBe(at('2026-12-09T00:00:00Z'));
    // New York in summer (UTC−4).
    expect(zonedTime('2026-07-01', '01:00', 'America/New_York')).toBe(at('2026-07-01T05:00:00Z'));
    // Spring-forward gap (02:30 does not exist on 2026-03-08 in New York) resolves forward.
    expect(zonedTime('2026-03-08', '02:30', 'America/New_York')).toBe(at('2026-03-08T07:30:00Z'));
    // Fall-back: 01:30 happens twice on 2026-11-01; the first (EDT) occurrence is used.
    expect(zonedTime('2026-11-01', '01:30', 'America/New_York')).toBe(at('2026-11-01T05:30:00Z'));
    // An invalid zone falls back to UTC.
    expect(dreamWindow(at('2026-12-09T02:00:00Z'), w, 'Not/AZone').current?.start).toBe(at('2026-12-09T01:00:00Z'));
  });

  it('treats start == end as a 24-hour window', () => {
    const d = dreamWindow(at('2026-12-09T12:00:00Z'), ['03:00', '03:00'], 'UTC');
    expect(d.current?.end).toBe(at('2026-12-10T03:00:00Z'));
  });

  it('counts boot and activity against idleness', () => {
    const clock = createFakeClock(1_000_000);
    const idle = createIdleTracker(clock, { idleMs: 45 * 60_000 });
    expect(idle.isIdle()).toBe(false);
    clock.advance(45 * 60_000);
    expect(idle.isIdle()).toBe(true);
    idle.note('v1');
    expect(idle.isIdle()).toBe(false);
    expect(idle.last()).toEqual({ source: 'v1', at: clock.now() });
    idle.note('pwa', clock.now() - 1000); // older pings never move the mark back
    expect(idle.last()?.source).toBe('v1');
    clock.advance(30 * 60_000);
    expect(idle.idleFor()).toBe(30 * 60_000);
  });

  it('splits about 15 % of days out', () => {
    let heldout = 0;
    for (let i = 0; i < 2000; i++) {
      const d = new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
      if (splitForDay(d) === 'heldout') heldout++;
    }
    expect(heldout / 2000).toBeGreaterThan(0.12);
    expect(heldout / 2000).toBeLessThan(0.18);
    expect(splitForDay('2026-12-08')).toBe(splitForDay('2026-12-08'));
  });
});

// ---------------------------------------------------------------------------
// palette
// ---------------------------------------------------------------------------

describe('palette', () => {
  it('starts from grey and mixes in the night categories', () => {
    expect(mixHex('#000000', '#ffffff', 0.5)).toBe('#808080');
    const p = derivePalette(['voice', 'preference'], null, '2026-12-08');
    expect(p).toHaveLength(PALETTE_SIZE);
    for (const c of p) expect(c).toMatch(/^#[0-9a-f]{6}$/);
    expect(p).not.toContain(BASE_GREY);
    expect(derivePalette(['voice', 'preference'], null, '2026-12-08')).toEqual(p);
    expect(derivePalette([], null)).toEqual(Array(PALETTE_SIZE).fill(BASE_GREY));
    const child = derivePalette(['tool_use'], p, '2026-12-09');
    expect(child).not.toEqual(p);
    expect(derivePalette([], p)).toEqual(p);
  });
});

// ---------------------------------------------------------------------------
// adapters helpers
// ---------------------------------------------------------------------------

describe('adapter helpers', () => {
  it('parses adapter ids and scales in llama-server order', () => {
    expect(adapterIdOfPath('/data/adapters/abc/adapter.gguf')).toBe('abc');
    expect(adapterIdOfPath('/adapters/abc/adapter.gguf')).toBe('abc');
    expect(adapterIdOfPath('/data/other.gguf')).toBeNull();
    const a = { id: 'a' } as never;
    const c = { id: 'c' } as never;
    expect(loadOrder({ active: a, previous: null, candidate: c })).toEqual(['a', 'c']);
    expect(scalesFor(['a', 'c'], 'c')).toEqual([
      { id: 0, scale: 0 },
      { id: 1, scale: 1 },
    ]);
    expect(scalesFor(['a', 'c'], null)).toEqual([
      { id: 0, scale: 0 },
      { id: 1, scale: 0 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// generation evals
// ---------------------------------------------------------------------------

describe('generation eval checkers', () => {
  it('checks IFEval instructions', () => {
    expect(checkIfeval({ type: 'lowercase' }, 'all lower')).toBe(true);
    expect(checkIfeval({ type: 'lowercase' }, 'Not lower')).toBe(false);
    expect(checkIfeval({ type: 'max_words', n: 3 }, 'one two three')).toBe(true);
    expect(checkIfeval({ type: 'max_words', n: 2 }, 'one two three')).toBe(false);
    expect(checkIfeval({ type: 'bullets', n: 2 }, '* a\n* b')).toBe(true);
    expect(checkIfeval({ type: 'bullets', n: 2 }, '* a\n* b\n- c')).toBe(false);
    expect(checkIfeval({ type: 'json' }, '```json\n{"a":1}\n```')).toBe(true);
    expect(checkIfeval({ type: 'json' }, 'nope')).toBe(false);
    expect(checkIfeval({ type: 'title' }, '<<Plan>>\nbody')).toBe(true);
    expect(checkIfeval({ type: 'paragraphs', n: 2 }, 'a\n***\nb')).toBe(true);
    expect(checkIfeval({ type: 'end_with', phrase: 'Any questions?' }, 'Done. Any questions?"')).toBe(true);
    expect(checkIfeval({ type: 'include', word: 'cat' }, 'concatenate')).toBe(false);
    expect(checkIfeval({ type: 'exclude', word: 'very' }, 'Very good')).toBe(false);
    expect(checkIfeval({ type: 'postscript', marker: 'P.S.' }, 'hi\nP.S. bye')).toBe(true);
    expect(checkIfeval({ type: 'placeholders', n: 2 }, '[name] at [address]')).toBe(true);
    expect(checkIfeval({ type: 'highlights', n: 1 }, 'an *important* bit')).toBe(true);
    expect(checkIfeval({ type: 'quoted' }, '"hi"')).toBe(true);
    expect(checkIfeval({ type: 'uppercase' }, 'LOUD')).toBe(true);
    expect(checkIfeval({ type: 'no_commas' }, 'a, b')).toBe(false);
    expect(checkIfeval({ type: 'min_words', n: 2 }, 'one')).toBe(false);
  });

  it('matches function calls by AST', () => {
    const first = builtinHermesFcSuite()[0];
    const tools = first?.kind === 'hermes_fc' ? first.tools : [];
    const call = (name: string, args: unknown) => ({
      tool_calls: [{ id: 't', type: 'function' as const, function: { name, arguments: JSON.stringify(args) } }],
    });
    const expect1 = { name: 'get_weather', args: { city: 'Paris', unit: 'celsius' } };
    expect(checkFunctionCall(expect1, call('get_weather', { city: ' paris ', unit: 'Celsius' }), tools)).toBe(true);
    expect(checkFunctionCall(expect1, call('get_weather', { city: 'Lyon', unit: 'celsius' }), tools)).toBe(false);
    expect(checkFunctionCall(expect1, call('set_timer', { minutes: 5 }), tools)).toBe(false);
    expect(checkFunctionCall(expect1, call('get_weather', { city: 'Paris', unit: 'celsius', bogus: 1 }), tools)).toBe(
      false,
    );
    expect(
      checkFunctionCall({ name: 'set_timer', args: { minutes: 5 } }, call('set_timer', { minutes: '5' }), tools),
    ).toBe(true);
    expect(checkFunctionCall({ none: true }, { tool_calls: [] }, tools)).toBe(true);
    expect(checkFunctionCall({ none: true }, call('set_timer', { minutes: 5 }), tools)).toBe(false);
  });

  it('ships 150 IFEval and 100 function-calling items with unique ids', () => {
    const ifeval = builtinIfevalSuite();
    const fc = builtinHermesFcSuite();
    expect(ifeval).toHaveLength(150);
    expect(fc).toHaveLength(100);
    expect(new Set([...ifeval, ...fc].map((i) => i.id)).size).toBe(250);
  });
});

// ---------------------------------------------------------------------------
// trainer client
// ---------------------------------------------------------------------------

describe('trainer client', () => {
  const paths = dreamPaths('/data', '/models/qwen');

  it('builds the config: init from the active adapter, base on consolidation nights', () => {
    const cfg = buildTrainerConfig({
      night: '2026-12-08',
      outputAdapterId: 'cand',
      activeAdapterId: 'act',
      deadline: 123.7,
      consolidation: false,
    });
    expect(cfg).toMatchObject({
      base_model_dir: '/base',
      work_dir: '/work',
      adapters_dir: '/adapters',
      init_adapter_dir: '/adapters/act',
      teacher_adapter_dir: '/adapters/act',
      best_adapter_dir: '/adapters/act',
      deadline: 123,
      evals: { pack_dir: '/evals' },
    });
    const cons = buildTrainerConfig({
      night: '2027-01-02',
      outputAdapterId: 'c',
      activeAdapterId: 'act',
      deadline: 1,
      consolidation: true,
    });
    expect(cons.init_adapter_dir).toBeNull();
    expect(cons.teacher_adapter_dir).toBe('/adapters/act');
  });

  it('runs rootless podman with the GPU devices, kept groups and every mount', () => {
    const { log } = createMemoryLogger('warn');
    const t = createContainerTrainer({ image: 'img:1', paths, log });
    expect(t.runArgs('/data/dream/2026-12-08/config.json')).toEqual([
      'run',
      '--rm',
      '--name',
      'ot-dream-trainer-2026-12-08',
      '--device',
      '/dev/kfd',
      '--device',
      '/dev/dri',
      '--group-add',
      'keep-groups',
      '--memory',
      '96g',
      '--network',
      'none',
      '-v',
      '/models/qwen:/base:ro',
      '-v',
      '/data/dream/2026-12-08:/work',
      '-v',
      '/data/adapters:/adapters',
      '-v',
      '/data/evals:/evals:ro',
      'img:1',
      'ot-dream',
      'run',
      '--config',
      '/work/config.json',
    ]);
    const docker = createContainerTrainer({ image: 'img:1', paths, log, bin: '/usr/bin/docker' });
    expect(docker.runArgs('/data/dream/n/config.json')).not.toContain('keep-groups');
  });

  it('gives the trainer no network unless the run flags name one', () => {
    const { log } = createMemoryLogger('warn');
    const args = (extraRunArgs?: string[]) =>
      createContainerTrainer({ image: 'img:1', paths, log, ...(extraRunArgs ? { extraRunArgs } : {}) }).runArgs(
        '/data/dream/n/config.json',
      );
    const networkOf = (a: string[]) => a.filter((x, i) => x.startsWith('--network') || a[i - 1] === '--network');
    expect(networkOf(args())).toEqual(['--network', 'none']);
    expect(networkOf(args(['--cpus', '8']))).toEqual(['--network', 'none']);
    // The flags come before the image, so they apply to the container, not to the trainer command.
    expect(args().indexOf('--network')).toBeLessThan(args().indexOf('img:1'));
    expect(networkOf(args(['--network', 'slirp4netns']))).toEqual(['--network', 'slirp4netns']);
    expect(networkOf(args(['--network=host']))).toEqual(['--network=host']);
  });

  function fakeSpawn(script: (argv: string[], child: FakeChild) => void) {
    const calls: string[][] = [];
    const spawn = (cmd: string, args: string[]) => {
      const child = new FakeChild();
      calls.push([cmd, ...args]);
      setImmediate(() => script(args, child));
      return child as never;
    };
    return { calls, spawn };
  }

  class FakeChild extends EventEmitter {
    stdout = new PassThrough();
    stderr = new PassThrough();
    killed: string[] = [];
    kill(sig: string) {
      this.killed.push(sig);
      return true;
    }
    exit(code: number | null, sig: string | null = null) {
      this.stdout.end();
      this.stderr.end();
      setImmediate(() => this.emit('close', code, sig));
    }
  }

  it('relays trainer lines and the exit code; removes a stale container first', async () => {
    const { log } = createMemoryLogger('warn');
    const { calls, spawn } = fakeSpawn((args, child) => {
      if (args[0] === 'run') {
        child.stdout.write('{"type":"progress","phase":"training","pct":10,"line":"step 1"}\n');
        child.stdout.write('loading weights...\n');
        child.stderr.write('warning: something\n');
        child.exit(0);
      } else child.exit(0);
    });
    const t = createContainerTrainer({ image: 'img', paths, log, spawn });
    const lines: unknown[] = [];
    const res = await t.run('/data/dream/n/config.json', new AbortController().signal, (l) => lines.push(l));
    expect(res.code).toBe(0);
    expect(calls[0]).toEqual(['podman', 'rm', '-f', 'ot-dream-trainer-n']);
    expect(calls[1]?.[1]).toBe('run');
    expect(lines).toEqual([{ type: 'progress', phase: 'training', pct: 10, line: 'step 1' }, 'loading weights...']);
  });

  it('stops the container on abort so the trainer can checkpoint', async () => {
    const { log } = createMemoryLogger('warn');
    let runChild: FakeChild | null = null;
    let running!: () => void;
    const started = new Promise<void>((r) => {
      running = r;
    });
    const { calls, spawn } = fakeSpawn((args, child) => {
      if (args[0] === 'run') {
        runChild = child;
        running();
      } else if (args[0] === 'stop') {
        child.exit(0);
        runChild?.exit(143);
      } else child.exit(0);
    });
    const t = createContainerTrainer({ image: 'img', paths, log, spawn, stopTimeoutS: 30 });
    const ac = new AbortController();
    const p = t.run('/data/dream/n/config.json', ac.signal, () => {});
    // Abort once the container runs (an abort during the stale-container removal never starts it).
    await started;
    ac.abort();
    expect((await p).code).toBe(143);
    expect(calls.find((c) => c[1] === 'stop')).toEqual(['podman', 'stop', '-t', '30', 'ot-dream-trainer-n']);
  });

  it('never starts the container when the abort lands during the stale-container removal', async () => {
    const { log } = createMemoryLogger('warn');
    const ac = new AbortController();
    const { calls, spawn } = fakeSpawn((args, child) => {
      if (args[0] === 'rm') ac.abort();
      if (args[0] === 'run') return; // would run until stopped
      child.exit(0);
    });
    const t = createContainerTrainer({ image: 'img', paths, log, spawn });
    const res = await t.run('/data/dream/n/config.json', ac.signal, () => {});
    expect(res.code).toBe(143);
    expect(calls.map((c) => c[1])).toEqual(['rm']);
  });

  it('stops a container whose abort arrived before the listener was attached', async () => {
    const { log } = createMemoryLogger('warn');
    const ac = new AbortController();
    let runChild: FakeChild | null = null;
    const { calls, spawn } = fakeSpawn((args, child) => {
      if (args[0] === 'run') runChild = child;
      else if (args[0] === 'stop') {
        child.exit(0);
        runChild?.exit(143);
      } else child.exit(0);
    });
    // Abort synchronously inside spawn('run'): after the post-rm check, before addEventListener.
    const t = createContainerTrainer({
      image: 'img',
      paths,
      log,
      spawn: (cmd, args) => {
        const c = spawn(cmd, args);
        if (args[0] === 'run') ac.abort();
        return c;
      },
    });
    const res = await t.run('/data/dream/n/config.json', ac.signal, () => {});
    expect(res.code).toBe(143);
    expect(calls.map((c) => c[1])).toEqual(['rm', 'run', 'stop', 'rm']);
  });

  it('reports a spawn failure as a fatal line', async () => {
    const { log } = createMemoryLogger('warn');
    const t = createContainerTrainer({
      image: 'img',
      paths,
      log,
      spawn: (_c, args) => {
        if (args[0] === 'run') throw new Error('ENOENT podman');
        const c = new FakeChild();
        setImmediate(() => c.exit(0));
        return c as never;
      },
    });
    const lines: unknown[] = [];
    expect((await t.run('/data/dream/n/config.json', new AbortController().signal, (l) => lines.push(l))).code).toBe(
      127,
    );
    expect(lines[0]).toMatchObject({ type: 'error', fatal: true });
  });

  it('parses trainer lines and reports missing or invalid output files', () => {
    expect(parseTrainerLine('{"type":"metric","name":"loss","value":1,"step":2}')).toEqual({
      type: 'metric',
      name: 'loss',
      value: 1,
      step: 2,
    });
    expect(parseTrainerLine('plain log')).toBeNull();
    expect(parseTrainerLine('{"type":"nope"}')).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'ot-dream-out-'));
    try {
      writeFileSync(join(dir, 'evals.json'), '{"schema_version":1}');
      const out = readTrainerOutputs(dir, join(dir, 'adapter'));
      expect(out.evals).toBeNull();
      expect(out.metrics).toBeNull();
      expect(out.problems).toEqual(['evals.json does not match the trainer contract', 'metrics.json is missing']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
