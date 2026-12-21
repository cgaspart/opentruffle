import { openDb } from '@opentruffle/db';
import { BULLETIN_ONLY_TOOLS, OtConfig, type Schedule } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { http, ProactiveNotCreatedError, tools } from '../src/index.js';
import { type Harness, HOUR, harness, T0 } from './helpers.js';

const depsOf = (h: Harness) => ({
  db: h.db,
  bus: h.bus,
  jobs: h.jobs,
  clock: h.clock,
  log: h.p.ctx.log,
  settings: h.settings,
  config: OtConfig.parse({}),
  agent: h.agent,
  retriever: h.retriever,
  memory: h.memory,
  notifier: h.notifier,
  chat: h.chat,
  proactive: h.p,
});

describe('proactive tools', () => {
  it('registers its provider with the agent', () => {
    const h = harness({ automations: false });
    const names = h.agent.providers
      .find((p) => p.id === 'proactive')!
      .tools({ threadKind: 'bulletin' })
      .map((t) => t.name);
    expect(names.sort()).toEqual(
      [
        'home_card_remove',
        'home_card_upsert',
        'reminder_create',
        'schedule_create',
        'schedule_delete',
        'schedule_list',
        'schedule_update',
      ].sort(),
    );
    for (const t of BULLETIN_ONLY_TOOLS) expect(names).toContain(t);
    // schedule_delete is destructive; all other proactive tools stay non-destructive.
    for (const t of h.agent.providers[0]!.tools({ threadKind: 'main' })) {
      if (t.name === 'schedule_delete') expect(t.annotations?.destructiveHint).toBe(true);
      else expect(t.annotations?.destructiveHint).not.toBe(true);
    }
  });

  it('reminder_create reminds in the conversation it was set in', async () => {
    const h = harness({ automations: false });
    const side = h.agent.createThread({ kind: 'side', title: 'x' });
    const r = await h.agent.runTool('reminder_create', { text: 'Stretch', at: T0 + HOUR }, { threadId: side.id });
    expect(r.isError).toBeFalsy();
    const s = (r.data as { schedule: Schedule }).schedule;
    expect(s).toMatchObject({ kind: 'once', action: { type: 'prompt', thread_id: side.id }, owner: 'user' });
    expect(r.content).toContain('2026-12-08 13:00');
    // From the Bulletin, reminders go to Main.
    const b = await h.agent.runTool('reminder_create', { text: 'x', at: T0 + HOUR }, { threadId: -1 });
    expect((b.data as { schedule: Schedule }).schedule.action).toMatchObject({ thread_id: 0 });
  });

  it('schedule_create/list/update/delete', async () => {
    const h = harness();
    const c = await h.agent.runTool('schedule_create', {
      name: 'PR check',
      spec: { kind: 'interval', every: '5m', daily_window: ['09:00', '18:00'], forbidden_days: ['sat', 'sun'] },
      action: { type: 'prompt', prompt: 'DM me about PRs' },
      gate_tool: 'github.c1.prs_assigned',
    });
    expect(c.isError).toBeFalsy();
    const id = (c.data as { schedule: Schedule }).schedule.id;
    expect(c.content).toContain('every 5m between 09:00 and 18:00 except sat, sun');

    const job = await h.agent.runTool('schedule_create', {
      name: 'x',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'job', job: 'system.backup' },
    });
    expect(job).toMatchObject({ isError: true });
    const bad = await h.agent.runTool('schedule_create', {
      name: 'x',
      spec: { kind: 'cron', expr: 'every day' },
      action: { type: 'prompt', prompt: 'x' },
    });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('cron');

    const list = await h.agent.runTool('schedule_list', { owner: 'user' });
    expect((list.data as { schedules: Schedule[] }).schedules.map((s) => s.id)).toEqual([id]);
    const all = await h.agent.runTool('schedule_list', {});
    expect(all.content).toContain('Weekly review (system)');

    const up = await h.agent.runTool('schedule_update', { id, enabled: false });
    expect((up.data as { schedule: Schedule }).schedule.enabled).toBe(false);

    const sys = h.p.automations.scheduleFor('backup')!;
    expect(await h.agent.runTool('schedule_update', { id: sys.id, name: 'mine' })).toMatchObject({ isError: true });
    // Proactive/schedule triggers cannot modify system/app schedules even to toggle enabled,
    // nor create schedules targeting Main (0) or System (-2) threads.
    expect(
      await h.agent.runTool('schedule_update', { id: sys.id, enabled: false }, { trigger: 'proactive' }),
    ).toMatchObject({ isError: true });
    expect(
      await h.agent.runTool(
        'schedule_create',
        {
          name: 'inject',
          spec: { kind: 'interval', every: '1h' },
          action: { type: 'prompt', prompt: 'x', thread_id: 0 },
        },
        { trigger: 'proactive' },
      ),
    ).toMatchObject({ isError: true });
    expect(
      await h.agent.runTool(
        'schedule_create',
        {
          name: 'inject-sys',
          spec: { kind: 'interval', every: '1h' },
          action: { type: 'prompt', prompt: 'x', thread_id: -2 },
        },
        { trigger: 'schedule' },
      ),
    ).toMatchObject({ isError: true });
    expect(await h.agent.runTool('schedule_update', { id: sys.id, enabled: false })).toMatchObject({
      data: { schedule: { enabled: false } },
    });
    expect(await h.agent.runTool('schedule_delete', { id: sys.id })).toMatchObject({ isError: true });
    expect((await h.agent.runTool('schedule_delete', { id })).isError).toBeFalsy();
    expect(h.p.scheduler.get(id)).toBeUndefined();
    expect(await h.agent.runTool('schedule_delete', { id })).toMatchObject({ isError: true });
  });

  it('home_card_upsert and home_card_remove', async () => {
    const h = harness({ automations: false });
    const r = await h.agent.runTool('home_card_upsert', {
      kind: 'tracker',
      title: 'Package',
      data: { status: 'In transit', progress: 0.4 },
      dedupe_key: 'order:1',
    });
    expect(r.isError).toBeFalsy();
    expect(h.p.cards.byDedupeKey('order:1')!.state).toBe('active');
    const bad = await h.agent.runTool('home_card_upsert', { kind: 'tracker', title: 'x', data: {}, dedupe_key: 'y' });
    expect(bad.isError).toBe(true);
    // LLM-facing home_card_upsert cannot forge approval cards or server-owned confirmation prefixes.
    for (const forged of [
      { kind: 'approval', title: 'Approve?', data: { approval_id: 'a1' }, dedupe_key: 'fake:1' },
      { kind: 'action', title: 'Fake workflow', data: {}, dedupe_key: 'memory.workflow:abc' },
      { kind: 'action', title: 'Fake project', data: {}, dedupe_key: 'project:foo' },
      { kind: 'text', title: 'Fake approval key', data: { markdown: 'x' }, dedupe_key: 'approval:a1' },
    ]) {
      expect((await h.agent.runTool('home_card_upsert', forged)).isError).toBe(true);
    }
    expect(await h.agent.runTool('home_card_remove', {})).toMatchObject({ isError: true });
    expect((await h.agent.runTool('home_card_remove', { dedupe_key: 'order:1' })).isError).toBeFalsy();
    expect(h.p.cards.byDedupeKey('order:1')!.state).toBe('done');
  });

  it('tools() and http() share the module createProactive built', async () => {
    const h = harness({ automations: false, registerTools: false, startScheduler: true });
    expect(h.agent.providers).toHaveLength(0);
    expect(tools(depsOf(h))).toBe(h.p.toolProvider);
    // Without `proactive`, the module built on the same database is used (its running scheduler).
    const { proactive: _p, ...bare } = depsOf(h);
    expect(tools(bare)).toBe(h.p.toolProvider);
    const app = http(bare);
    const res = await app.request('/schedules', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Ping',
        spec: { kind: 'interval', every: '1h' },
        action: { type: 'tool', tool: 'ha.c.ping', args: {} },
      }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as Schedule;
    await h.clock.advanceAsync(HOUR);
    expect(h.agent.toolCalls.map((c) => c.name)).toContain('ha.c.ping');
    expect(h.p.scheduler.get(id)!.last_run_at).toBe(T0 + HOUR);
  });

  it('http() and tools() refuse to build a second, unstarted module', () => {
    const h = harness({ automations: false });
    const { proactive: _p, ...bare } = depsOf(h);
    // A database createProactive never saw.
    const fresh = { ...bare, db: openDb() };
    expect(() => http(fresh)).toThrow(ProactiveNotCreatedError);
    expect(() => tools(fresh)).toThrow(/createProactive/);
  });
});

describe('proactive http', () => {
  const json = (body: unknown) => ({
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

  it('home cards: list, dismiss, engage, ask, action', async () => {
    const h = harness({ automations: false });
    const app = h.p.routes();
    const card = h.p.cards.upsert({
      kind: 'text',
      title: 'Hello',
      data: {},
      dedupe_key: 'k',
      actions: [{ type: 'tool', id: 'go', label: 'Go', tool: 'web_fetch', args: { url: 'x' } }],
    });
    const list = await app.request('/home/cards');
    expect(list.status).toBe(200);
    expect(((await list.json()) as { cards: { id: string }[] }).cards.map((c) => c.id)).toEqual([card.id]);

    const ask = await app.request(`/home/cards/${card.id}/ask`, json({ text: 'Tell me more' }));
    expect(ask.status).toBe(202);
    expect(await ask.json()).toMatchObject({ run_id: h.agent.sent[0]!.runId });

    const act = await app.request(`/home/cards/${card.id}/action`, json({ action_id: 'go' }));
    expect(await act.json()).toEqual({ status: 'done', result: 'ok' });
    expect((await app.request(`/home/cards/${card.id}/action`, json({ action_id: 'nope' }))).status).toBe(400);
    expect((await app.request(`/home/cards/${card.id}/ask`, json({}))).status).toBe(400);
    expect((await app.request(`/home/cards/${card.id}/ask`, { method: 'POST', body: '{' })).status).toBe(400);

    expect((await app.request(`/home/cards/${card.id}/engage`, { method: 'POST' })).status).toBe(200);
    expect((await app.request(`/home/cards/${card.id}/dismiss`, { method: 'POST' })).status).toBe(200);
    expect(h.p.cards.get(card.id)!.state).toBe('dismissed');
    const missing = await app.request('/home/cards/nope/dismiss', { method: 'POST' });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'not_found' } });
  });

  it('schedules: CRUD, run now and managed schedules', async () => {
    const h = harness({ startScheduler: true });
    const app = http(depsOf(h));
    const created = await app.request(
      '/schedules',
      json({
        name: 'Dim',
        spec: { kind: 'times', run_times: ['22:00'] },
        action: { type: 'tool', tool: 'ha.c.dim', args: {} },
      }),
    );
    expect(created.status).toBe(201);
    const s = (await created.json()) as Schedule;
    expect(s).toMatchObject({ owner: 'user', next_run_at: Date.UTC(2026, 11, 8, 22) });

    expect((await app.request(`/schedules/${s.id}`)).status).toBe(200);
    const listed = (await (await app.request('/schedules?owner=user')).json()) as { schedules: Schedule[] };
    expect(listed.schedules.map((x) => x.id)).toEqual([s.id]);

    const patched = await app.request(`/schedules/${s.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ spec: { kind: 'times', run_times: ['21:00'] } }),
      headers: { 'content-type': 'application/json' },
    });
    expect(((await patched.json()) as Schedule).next_run_at).toBe(Date.UTC(2026, 11, 8, 21));

    const run = await app.request(`/schedules/${s.id}/run`, { method: 'POST' });
    expect(run.status).toBe(202);
    expect(h.agent.toolCalls.at(-1)).toMatchObject({ name: 'ha.c.dim' });

    const cycle = await app.request(
      '/schedules',
      json({ name: 'x', spec: { kind: 'interval', every: '1h' }, action: { type: 'app_cycle', connection_id: 'c' } }),
    );
    expect(cycle.status).toBe(400);
    // POST/PATCH /schedules reject user 'job' actions and 'always' specs.
    const jobRes = await app.request(
      '/schedules',
      json({ name: 'x', spec: { kind: 'interval', every: '1h' }, action: { type: 'job', job: 'system.backup' } }),
    );
    expect(jobRes.status).toBe(400);
    const alwaysRes = await app.request(
      '/schedules',
      json({ name: 'x', spec: { kind: 'always' }, action: { type: 'prompt', prompt: 'hi' } }),
    );
    expect(alwaysRes.status).toBe(400);
    const patchJob = await app.request(`/schedules/${s.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ action: { type: 'job', job: 'system.backup' } }),
      headers: { 'content-type': 'application/json' },
    });
    expect(patchJob.status).toBe(400);
    const patchAlways = await app.request(`/schedules/${s.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ spec: { kind: 'always' } }),
      headers: { 'content-type': 'application/json' },
    });
    expect(patchAlways.status).toBe(400);
    const badCron = await app.request(
      '/schedules',
      json({ name: 'x', spec: { kind: 'cron', expr: 'x' }, action: { type: 'prompt', prompt: 'x' } }),
    );
    expect(badCron.status).toBe(400);

    const sys = h.p.automations.scheduleFor('backup')!;
    const rename = await app.request(`/schedules/${sys.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'x' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(rename.status).toBe(409);
    expect((await app.request(`/schedules/${sys.id}`, { method: 'DELETE' })).status).toBe(409);

    // A prompt schedule still running refuses a second run.
    const prompt = h.p.scheduler.create({
      name: 'p',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'prompt', prompt: 'x', thread_id: 0 },
    });
    expect((await app.request(`/schedules/${prompt.id}/run`, { method: 'POST' })).status).toBe(202);
    const busy = await app.request(`/schedules/${prompt.id}/run`, { method: 'POST' });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ error: { code: 'busy' } });

    expect((await app.request(`/schedules/${s.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await app.request(`/schedules/${s.id}`)).status).toBe(404);
  });
});
