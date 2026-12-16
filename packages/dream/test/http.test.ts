import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, harness, seedHistory, T0 } from './helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const call = async (h: Harness, method: string, path: string, body?: unknown) => {
  const res = await h.dream.routes().request(path, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

const toolCtx = () => ({
  runId: 'r',
  threadId: 0,
  trigger: 'user' as const,
  signal: new AbortController().signal,
  progress() {},
});

describe('dream routes', () => {
  it('lists dreams, pending lessons and settings; lessons can be rejected and restored', async () => {
    h = harness();
    const { lessons } = seedHistory(h);
    const list = await call(h, 'GET', '/dreams');
    expect(list.status).toBe(200);
    expect(list.body.dreams).toEqual([]);
    expect((list.body.status as { pending_lessons: number }).pending_lessons).toBe(6);

    const pending = await call(h, 'GET', '/dreams/pending-lessons');
    expect((pending.body.lessons as unknown[]).length).toBe(6);
    expect(Object.keys((pending.body.lessons as Record<string, unknown>[])[0] ?? {})).not.toContain('trained_in');

    const id = lessons[0]?.id as string;
    const rej = await call(h, 'POST', `/lessons/${id}/reject`);
    expect(rej.status).toBe(200);
    expect(rej.body.rejected).toBe(true);
    expect(h.dream.store.countPending()).toBe(5);
    // Rejected lessons stay listed (with a restore toggle).
    expect(((await call(h, 'GET', '/dreams/pending-lessons')).body.lessons as unknown[]).length).toBe(6);
    expect((await call(h, 'POST', `/lessons/${id}/restore`)).body.rejected).toBe(false);
    expect((await call(h, 'POST', '/lessons/nope/reject')).status).toBe(404);

    expect((await call(h, 'GET', '/dreams/settings')).body).toEqual({
      window: ['01:00', '07:00'],
      duration: 'regular',
      review_before: false,
      enabled: true,
    });
    const put = await call(h, 'PUT', '/dreams/settings', {
      window: ['23:00', '05:00'],
      duration: 'deep',
      review_before: true,
      enabled: true,
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ window: ['23:00', '05:00'], review_before: true });
    expect(h.settings.get('dream').mode).toBe('weights');
    expect((await call(h, 'PUT', '/dreams/settings', { ...put.body, duration: 'forever' })).status).toBe(400);
    expect((await call(h, 'PUT', '/dreams/settings', { window: ['23:00', '05:00'] })).status).toBe(400);
  });

  it('runs now, reports the night, and refuses conflicts', async () => {
    h = harness();
    seedHistory(h);
    const run = await call(h, 'POST', '/dreams/run-now');
    expect(run.status).toBe(202);
    await h.dream.whenIdle();
    const d = h.dream.store.dreams()[0];
    expect(d?.status).toBe('promoted');
    const again = await call(h, 'POST', '/dreams/run-now');
    expect(again.status).toBe(409);
    expect((again.body.error as { code: string }).code).toBe('conflict');

    const one = await call(h, 'GET', `/dreams/${d?.id}`);
    expect(one.status).toBe(200);
    expect((one.body.dream as { status: string }).status).toBe('promoted');
    expect((one.body.lessons as unknown[]).length).toBe(6);
    expect((one.body.adapter as { status: string }).status).toBe('active');
    expect(one.body.parent_adapter).toBeNull();
    expect((await call(h, 'GET', '/dreams/missing')).status).toBe(404);
  });

  it('shows both training thresholds when enough lessons still yield too few scored tokens', async () => {
    h = harness({ tuning: { minLessons: 4, minScoredTokens: 50_000 } });
    seedHistory(h);
    await h.dream.runNow();
    await h.dream.whenIdle();

    const list = await call(h, 'GET', '/dreams');
    const [night] = list.body.dreams as { scored_tokens: number; summary: string }[];
    expect(night).toMatchObject({ status: 'skipped', lessons_count: 6 });
    expect(night?.scored_tokens).toBeGreaterThan(0);
    expect(night?.summary).toContain(`6 lessons and ${night?.scored_tokens} scored tokens`);
    expect(night?.summary).toContain('at least 4 lessons and 50,000 scored tokens');
    expect(night).not.toHaveProperty('error');
    expect(h.trainer.calls).toHaveLength(0);
  });

  it('activates and resets adapters in the background', async () => {
    h = harness();
    seedHistory(h);
    await h.dream.runNow();
    await h.dream.whenIdle();
    const active = h.dream.registry.active();
    const reset = await call(h, 'POST', '/adapters/reset');
    expect(reset.status).toBe(202);
    await new Promise((r) => setImmediate(r));
    expect(h.dream.registry.active()).toBeNull();
    const back = await call(h, 'POST', `/adapters/${active?.id}/activate`);
    expect(back.status).toBe(202);
    await new Promise((r) => setImmediate(r));
    expect(h.dream.registry.active()?.id).toBe(active?.id);
    expect((await call(h, 'POST', '/adapters/nope/activate')).status).toBe(404);
  });

  it('refuses adapter changes while a night runs and wakes it', async () => {
    h = harness({ outcome: 'hang' });
    seedHistory(h);
    await h.dream.runNow();
    await h.trainer.started();
    expect((await call(h, 'POST', '/adapters/reset')).status).toBe(409);
    const wake = await call(h, 'POST', '/dreams/wake');
    expect(wake.status).toBe(202);
    await h.dream.whenIdle();
    expect(h.dream.store.dreams()[0]?.status).toBe('aborted');
  });

  it('pushes a notification when a background change fails', async () => {
    h = harness();
    seedHistory(h);
    await h.dream.runNow();
    await h.dream.whenIdle();
    h.supervisor.failNext('restartCore', new Error('core did not start'));
    await call(h, 'POST', '/adapters/reset');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const n = h.events.find((e) => e.type === 'notification');
    expect(n?.payload).toMatchObject({ title: 'Dream: reset to the base model failed', body: 'core did not start' });
  });
});

describe('dream tools', () => {
  it('reports status and lessons read-only', async () => {
    h = harness();
    seedHistory(h);
    const tools = h.dream.toolProvider.tools({ threadKind: 'main' });
    expect(tools.map((t) => t.name)).toEqual(['dream_status', 'dream_lessons']);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
    const status = tools[0];
    const lessons = tools[1];
    if (!status || !lessons) return;

    const s1 = await status.execute({}, toolCtx());
    expect(s1.content).toContain('Mode: weights');
    expect(s1.content).toContain('Pending lessons: 6');
    expect(s1.content).toContain('Active adapter: none (base model)');

    const pending = await lessons.execute({}, toolCtx());
    expect(String(pending.content).split('\n')).toHaveLength(6);

    await h.dream.runNow();
    await h.dream.whenIdle();
    const s2 = await status.execute({ nights: 1 }, toolCtx());
    expect(s2.content).toContain("- 2026-12-08: promoted — I'll keep my answers short");
    const night = await lessons.execute({ night: '2026-12-08' }, toolCtx());
    expect(String(night.content).split('\n')).toHaveLength(6);
    const none = await lessons.execute({ night: '2020-01-01' }, toolCtx());
    expect(none.isError).toBe(true);
    expect((await lessons.execute({}, toolCtx())).content).toBe('No pending lessons.');
    expect(T0).toBeGreaterThan(0);
  });
});

describe('POST /dreams/doctor', () => {
  it('runs the smoke test through the module and reports the previous mode', async () => {
    h = harness({ dream: { mode: 'insights_only', mode_reason: 'old failure' } });
    h.trainer.doctorResult = { ok: true, served: true };
    const r = await call(h, 'POST', '/dreams/doctor', {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, mode: 'weights', previous_mode: 'insights_only', reason: null });
    expect((r.body.report as { ok: boolean }).ok).toBe(true);
    expect(h.settings.get('dream').mode).toBe('weights');
  });

  it('skips on a profile without weight updates and validates the body', async () => {
    h = harness({ profile: 'turbo' });
    const r = await call(h, 'POST', '/dreams/doctor', {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, skipped: true, report: null });
    expect((await call(h, 'POST', '/dreams/doctor', { steps: 0 })).status).toBe(400);
  });
});
