import { afterEach, expect, it } from 'vitest';
import { adapterGguf, DEFAULT_TUNING, ENGINES_STOPPED_KEY } from '../src/index.js';
import { addFeedbackChange, addMoment, DAY, dayOf, type Harness, HOUR, harness, MIN, seedHistory } from './helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

it('accumulates lessons across idle windows at production thresholds and keeps the last good adapter', async () => {
  h = harness({
    start: Date.parse('2026-12-08T21:00:00+08:00'),
    dream: { window: ['03:00', '08:00'] },
    tuning: DEFAULT_TUNING,
    autoStart: true,
  });
  h.settings.set('timezone', 'Asia/Manila');
  const { dream, clock, supervisor, trainer } = h;
  const { store, registry } = dream;

  // Feed the normal discovery, lint and export path. The preflight estimates one token per four ASCII letters/spaces.
  function feedback(count: number, tokens: number) {
    const assistant = ''.padEnd(4 * tokens, 'Start by reviewing the calendar and setting aside time for each task ');
    for (let i = count; i > 0; i--) {
      addFeedbackChange(h, addMoment(h, { at: clock.now() - i * 5 * MIN, assistant }));
    }
  }

  async function overnight(night: string, status: 'skipped' | 'promoted' | 'rejected', lessons: number) {
    const before = supervisor.calls.length;
    const started = clock.now() + 6 * HOUR;
    dream.noteActivity('user_message');
    await clock.advanceAsync(DAY);
    await dream.whenIdle();
    const row = store.dreamByNight(night);
    expect(row).toMatchObject({ status, started_at: started, lessons_count: lessons });
    expect(row?.ended_at).toBeLessThan(started + 5 * HOUR);
    expect(store.countPending()).toBe(status === 'skipped' ? lessons : 0);
    const calls = supervisor.calls.slice(before);
    if (status === 'skipped') expect(calls).toHaveLength(0);
    else {
      expect(calls.filter((c) => c.op === 'stop').map((c) => c.unit)).toEqual(['ot-llm-core', 'ot-llm-embed']);
    }
    expect(supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
    expect(store.getState(ENGINES_STOPPED_KEY, null)).toBeNull();
    return row;
  }

  // December 7 and 10 are held-out days under the real date hash. The other evenings here are train days.
  for (let i = 0; i < 4; i++) {
    addMoment(h, { at: clock.now() - DAY + i * MIN, user: `Could you move meeting ${i} to Friday afternoon?` });
  }
  feedback(39, 1300);
  const short = await overnight('2026-12-09', 'skipped', 39);
  expect(short?.scored_tokens).toBe(50_700);
  expect(short?.error).toContain('39/40 lessons');

  feedback(1, 1300);
  const unjudgeable = await overnight('2026-12-10', 'skipped', 40);
  expect(unjudgeable?.error).toContain('authorship_margin 4');
  expect(trainer.calls).toHaveLength(0);
  const pending = new Set(store.pendingLessons().map((lesson) => lesson.id));

  addMoment(h, { at: clock.now() - MIN, user: 'Can you leave my afternoons free next week?' });
  const promoted = await overnight('2026-12-11', 'promoted', 40);
  const first = trainer.calls[0]!;
  const records = first.dataset.filter((r) => r.type === 'lesson');
  expect(records).toHaveLength(40);
  expect(new Set(records.map((r) => r.lesson_id))).toEqual(pending);
  expect(first.dataset.filter((r) => r.type === 'personalization' && r.kind === 'authored')).toHaveLength(5);
  const active = first.config.output_adapter_id;
  expect(promoted?.adapter_id).toBe(active);
  expect(registry.active()?.id).toBe(active);

  feedback(40, 1249);
  const gathering = await overnight('2026-12-12', 'skipped', 40);
  expect(gathering?.scored_tokens).toBe(49_960);
  expect(trainer.calls).toHaveLength(1);

  feedback(1, 40); // Exactly 50,000 estimated tokens across the new lessons.
  trainer.outcome = 'regress';
  const rejected = await overnight('2026-12-13', 'rejected', 41);
  expect(rejected?.error).toContain('wikitext_ppl regressed');
  expect(trainer.calls).toHaveLength(2);
  const second = trainer.calls[1]!;
  expect(second.config.init_adapter_dir).toBe(`/adapters/${active}`);
  const newLessons = second.dataset.filter((r) => r.type === 'lesson');
  expect(newLessons).toHaveLength(41);
  expect(newLessons.some((r) => pending.has(String(r.lesson_id)))).toBe(false);
  expect(registry.active()?.id).toBe(active);
  expect(supervisor.adapters()).toEqual({ activePath: adapterGguf(dream.ctx, active) });
  expect(store.trainedDreams(7).map((d) => d.night)).toEqual(['2026-12-13', '2026-12-11']);
  expect(h.logs.filter((l) => l.msg === 'dream: night started').map((l) => l.trigger)).toEqual(
    Array(5).fill('scheduled'),
  );
});

it('keeps the last good parent through seven simulated training nights and can restore the oldest adapter', async () => {
  h = harness({ autoStart: true });
  const { clock, dream, trainer, supervisor } = h;
  const { registry, store } = dream;
  const promoted: string[] = [];
  const nights: string[] = [];
  for (let i = 0; i < 7; i++) {
    const parent = promoted.at(-1) ?? null;
    seedHistory(h);
    const reject = i === 3;
    trainer.outcome = reject ? 'regress' : 'promote';
    await clock.advanceAsync(DAY);
    await dream.whenIdle();
    const night = dayOf(clock.now());
    nights.unshift(night);
    const row = store.dreamByNight(night);
    expect(row?.status).toBe(reject ? 'rejected' : 'promoted');
    const candidate = trainer.calls[i]!.config.output_adapter_id;
    expect(row?.adapter_id).toBe(candidate);
    expect(store.adapter(candidate)?.parent_id).toBe(parent);
    expect(trainer.calls[i]!.config.init_adapter_dir).toBe(parent ? `/adapters/${parent}` : null);
    if (!reject) promoted.push(candidate);
    expect(registry.active()?.id).toBe(promoted.at(-1));
    expect(registry.loaded()).toEqual(promoted.slice(-2).reverse());
    expect(supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
  }
  expect(trainer.calls).toHaveLength(7);
  expect(store.trainedDreams(7).map((row) => row.night)).toEqual(nights);
  const oldest = promoted[0]!;
  expect(store.adapter(oldest)?.status).toBe('retired');
  await dream.activate(oldest);
  expect(registry.active()?.id).toBe(oldest);
  expect(registry.loaded()).toEqual([oldest, promoted.at(-1)]);
  expect(supervisor.adapters().activePath).toBe(adapterGguf(dream.ctx, oldest));
});
