import { JOB_TYPES } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { ScheduleBusyError, ScheduleManagedError, ScheduleValidationError } from '../src/index.js';
import { DAY, eventsOf, HOUR, harness, jobsOf, MIN, settle, T0 } from './helpers.js';

const utc = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h, m);
const opts = { automations: false, startScheduler: true } as const;

describe('scheduler (fake clock)', () => {
  it('fires interval schedules on their ticks and persists run state', async () => {
    const h = harness(opts);
    const s = h.p.scheduler.create({
      name: 'ping',
      owner: 'system',
      spec: { kind: 'interval', every: '15m' },
      action: { type: 'job', job: 'test.ping', payload: { n: 1 } },
    });
    expect(s.next_run_at).toBe(T0 + 15 * MIN);
    await h.clock.advanceAsync(14 * MIN);
    expect(jobsOf(h, 'test.ping')).toHaveLength(0);
    await h.clock.advanceAsync(MIN);
    const jobs = jobsOf(h, 'test.ping');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toEqual({ n: 1 });
    expect(jobs[0]!.dedupe_key).toBe(`schedule:${s.id}`);
    const cur = h.p.scheduler.get(s.id)!;
    expect(cur.last_run_at).toBe(T0 + 15 * MIN);
    expect(cur.last_status).toBe('ok');
    expect(cur.next_run_at).toBe(T0 + 30 * MIN);
    expect(eventsOf(h, 'schedule.fired').map((e) => e.payload.status)).toEqual(['running', 'ok']);
    expect(h.p.scheduler.runs(s.id)[0]).toMatchObject({ status: 'ok', trigger: 'timer' });
  });

  it('only fires inside daily_window', async () => {
    const h = harness(opts);
    const s = h.p.scheduler.create({
      name: 'window',
      owner: 'system',
      spec: { kind: 'interval', every: '1h', daily_window: ['08:00', '10:00'] },
      action: { type: 'job', job: 'test.win' },
    });
    // Created at 12:00: next tick is outside the window → tomorrow 08:00.
    expect(s.next_run_at).toBe(utc(9, 8));
    const fired: number[] = [];
    h.bus.on('schedule.fired', (e) => {
      if (e.payload.status === 'ok') fired.push(h.clock.now());
    });
    await h.clock.advanceAsync(utc(10, 12) - T0);
    expect(fired).toEqual([utc(9, 8), utc(9, 9), utc(10, 8), utc(10, 9)]);
  });

  it('respects allowed and forbidden days in the user timezone', async () => {
    const h = harness({ ...opts, settings: { timezone: 'America/New_York' } });
    h.p.scheduler.create({
      name: 'weekdays',
      owner: 'system',
      spec: { kind: 'times', run_times: ['09:00'], forbidden_days: ['sat', 'sun'] },
      action: { type: 'job', job: 'test.days' },
    });
    const fired: string[] = [];
    h.bus.on('schedule.fired', (e) => {
      if (e.payload.status === 'ok') fired.push(new Date(h.clock.now()).toISOString());
    });
    await h.clock.advanceAsync(7 * DAY);
    // 09:00 New York = 14:00 UTC; a week from Tue 12:00 UTC fires Tue–Fri and Mon, skipping Sat 12 and Sun 13.
    expect(fired).toEqual([
      '2026-12-08T14:00:00.000Z',
      '2026-12-09T14:00:00.000Z',
      '2026-12-10T14:00:00.000Z',
      '2026-12-11T14:00:00.000Z',
      '2026-12-14T14:00:00.000Z',
    ]);
  });

  it('coalesces ticks missed while the box was off into one run', async () => {
    const h = harness(opts);
    const s = h.p.scheduler.create({
      name: 'hourly',
      owner: 'system',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'job', job: 'test.hourly' },
    });
    h.p.scheduler.stop(); // the box sleeps…
    h.clock.advance(5 * HOUR + 10 * MIN);
    expect(h.clock.pendingTimers()).toBe(0);
    h.p.scheduler.start(); // …and wakes up
    await h.clock.advanceAsync(0);
    await settle();
    const runs = h.p.scheduler.runs(s.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.coalesced).toBe(4); // 14:00..17:00 folded into the 13:00 catch-up run
    expect(jobsOf(h, 'test.hourly')).toHaveLength(1);
    const statuses = eventsOf(h, 'schedule.fired').map((e) => e.payload.status);
    expect(statuses).toContain('coalesced');
    const cur = h.p.scheduler.get(s.id)!;
    expect(cur.next_run_at).toBe(h.clock.now() + HOUR);
  });

  it('a one-shot whose time passed while off still fires once', async () => {
    const h = harness({ automations: false });
    const s = h.p.scheduler.create({
      name: 'once',
      owner: 'system',
      spec: { kind: 'once', at: T0 + HOUR },
      action: { type: 'job', job: 'test.once' },
    });
    h.clock.advance(3 * HOUR);
    h.p.start();
    await h.clock.advanceAsync(0);
    await settle();
    expect(jobsOf(h, 'test.once')).toHaveLength(1);
    expect(h.p.scheduler.get(s.id)!.next_run_at).toBeNull();
    await h.clock.advanceAsync(DAY);
    expect(jobsOf(h, 'test.once')).toHaveLength(1);
  });

  it('never overlaps runs of the same schedule', async () => {
    const h = harness(opts);
    const s = h.p.scheduler.create({
      name: 'digest',
      spec: { kind: 'interval', every: '15m' },
      action: { type: 'prompt', prompt: 'Summarise my inbox', thread_id: 0 },
    });
    await h.clock.advanceAsync(15 * MIN);
    expect(h.agent.runs).toHaveLength(1);
    expect(h.agent.runs[0]).toMatchObject({ threadId: 0, trigger: 'schedule' });
    expect(h.agent.runs[0]!.seed[0]).toMatchObject({ role: 'context', content: 'Summarise my inbox' });
    expect(h.p.scheduler.running()).toEqual([s.id]);

    await h.clock.advanceAsync(15 * MIN); // still running → coalesced, no second run
    expect(h.agent.runs).toHaveLength(1);
    expect(eventsOf(h, 'schedule.fired').at(-1)!.payload.status).toBe('coalesced');
    await expect(h.p.scheduler.runNow(s.id)).rejects.toBeInstanceOf(ScheduleBusyError);

    h.agent.finish(h.agent.runs[0]!.id, 'ok', 'done');
    await h.p.scheduler.whenIdle();
    expect(h.p.scheduler.get(s.id)!.last_status).toBe('ok');
    expect(h.p.scheduler.runs(s.id)[1]).toMatchObject({ status: 'ok', run_id: h.agent.runs[0]!.id });

    await h.clock.advanceAsync(15 * MIN);
    expect(h.agent.runs).toHaveLength(2);
  });

  it('records failed prompt runs as errors', async () => {
    const h = harness(opts);
    const s = h.p.scheduler.create({
      name: 'fails',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'prompt', prompt: 'x', thread_id: 0 },
    });
    h.agent.autoFinish = { status: 'error', error: 'engine down' };
    await h.clock.advanceAsync(HOUR);
    await h.p.scheduler.whenIdle();
    expect(h.p.scheduler.get(s.id)!.last_status).toBe('error');
    expect(h.p.scheduler.runs(s.id)[0]!.error).toBe('engine down');
  });

  it('a gate returning {wake:false} skips the LLM; wake:true passes its context; non-read-only gates are rejected (MD-4)', async () => {
    const h = harness(opts);
    h.db
      .prepare(
        `INSERT INTO tool_index(qualified_name, app_id, connection_id, name, description, input_schema, annotations, updated_at)
         VALUES ('github.c1.prs_assigned', 'github', 'c1', 'prs_assigned', 'x', '{}', '{"readOnlyHint":true}', 0),
                ('github.c1.merge_pr', 'github', 'c1', 'merge_pr', 'x', '{}', '{"readOnlyHint":false}', 0)`,
      )
      .run();
    let wake = false;
    h.agent.toolHandler = (name) =>
      name === 'github.c1.prs_assigned'
        ? { content: '', data: { wake, context: '2 PRs need review' } }
        : { content: 'ok' };
    const s = h.p.scheduler.create({
      name: 'pr check',
      spec: { kind: 'interval', every: '5m' },
      action: { type: 'prompt', prompt: 'DM me on Slack about my PRs', thread_id: 0 },
      gate_tool: 'github.c1.prs_assigned',
    });
    await h.clock.advanceAsync(5 * MIN);
    expect(h.agent.toolCalls[0]).toMatchObject({ name: 'github.c1.prs_assigned', ctx: { trigger: 'schedule' } });
    expect(h.agent.runs).toHaveLength(0);
    expect(h.p.scheduler.get(s.id)!.last_status).toBe('skipped_gate');

    wake = true;
    h.agent.autoFinish = { status: 'ok' };
    await h.clock.advanceAsync(5 * MIN);
    await h.p.scheduler.whenIdle();
    expect(h.agent.runs).toHaveLength(1);
    expect(h.agent.runs[0]!.seed[0]!.content).toContain('2 PRs need review');
    expect(h.p.scheduler.get(s.id)!.last_status).toBe('ok');

    // A gate that errors, or does not answer {wake}, is an error and the action does not run.
    h.agent.toolHandler = () => ({ content: 'not json' });
    await h.clock.advanceAsync(5 * MIN);
    expect(h.agent.runs).toHaveLength(1);
    expect(h.p.scheduler.get(s.id)!.last_status).toBe('error');
    // JSON content works as well as structured data.
    h.agent.toolHandler = () => ({ content: '{"wake": false}' });
    await h.clock.advanceAsync(5 * MIN);
    expect(h.p.scheduler.get(s.id)!.last_status).toBe('skipped_gate');

    // Write or unknown gate_tool is refused before calling agent.callTool (MD-4, N-MD-12).
    const beforeCalls = h.agent.toolCalls.length;
    const writeGate = h.p.scheduler.create({
      name: 'bad gate',
      spec: { kind: 'interval', every: '5m' },
      action: { type: 'prompt', prompt: 'x' },
      gate_tool: 'github.c1.merge_pr',
    });
    const userGate = h.p.scheduler.create({
      name: 'user tool gate',
      spec: { kind: 'interval', every: '5m' },
      action: { type: 'prompt', prompt: 'x' },
      gate_tool: 'custom_python_tool',
    });
    await h.clock.advanceAsync(5 * MIN);
    expect(h.agent.toolCalls.length).toBe(beforeCalls + 1); // only github.c1.prs_assigned ran
    expect(h.p.scheduler.get(writeGate.id)!.last_status).toBe('error');
    expect(h.p.scheduler.get(userGate.id)!.last_status).toBe('error');
  });

  it('runNow bypasses the gate and returns the run id', async () => {
    const h = harness(opts);
    h.agent.toolHandler = () => ({ content: '', data: { wake: false } });
    const s = h.p.scheduler.create({
      name: 'manual',
      spec: { kind: 'times', run_times: ['06:00'] },
      action: { type: 'prompt', prompt: 'hello', thread_id: 0 },
      gate_tool: 'gate',
    });
    const r = await h.p.scheduler.runNow(s.id);
    expect(r.runId).toBe(h.agent.runs[0]!.id);
    expect(h.agent.toolCalls).toHaveLength(0);
    expect(h.p.scheduler.runs(s.id)[0]!.trigger).toBe('manual');
  });

  it('prompt actions without a thread run in a reused automation thread', async () => {
    const h = harness(opts);
    h.agent.autoFinish = { status: 'ok' };
    const s = h.p.scheduler.create({
      name: 'Dim LEDs',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'prompt', prompt: 'Dim the LEDs' },
    });
    await h.p.scheduler.runNow(s.id);
    await h.p.scheduler.whenIdle();
    await h.p.scheduler.runNow(s.id);
    const threads = h.agent.runs.map((r) => r.threadId);
    expect(new Set(threads).size).toBe(1);
    expect(h.agent.findThread({ kind: 'automation' })).toMatchObject({ id: threads[0], title: 'Dim LEDs' });
  });

  it('tool, app_cycle and job actions', async () => {
    const h = harness(opts);
    const tool = h.p.scheduler.create({
      name: 'lights',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'tool', tool: 'ha.home.light_off', args: { room: 'office' } },
    });
    await h.p.scheduler.runNow(tool.id);
    expect(h.agent.toolCalls[0]).toMatchObject({
      name: 'ha.home.light_off',
      args: { room: 'office' },
      ctx: { trigger: 'schedule' },
    });
    const cycle = h.p.scheduler.create({
      name: 'gmail',
      spec: { kind: 'interval', every: '10m' },
      action: { type: 'app_cycle', connection_id: 'conn-1' },
      owner: 'app',
      app_id: 'gmail',
    });
    const r = await h.p.scheduler.runNow(cycle.id);
    const job = h.jobs.get(r.jobId!)!;
    expect(job).toMatchObject({ type: JOB_TYPES.appCycle, dedupe_key: 'apps.cycle:conn-1' });
    expect(job.payload).toEqual({ connection_id: 'conn-1', app_id: 'gmail', schedule_id: cycle.id });
    expect(() => h.p.scheduler.removeUser(cycle.id)).toThrow(ScheduleManagedError);
  });

  it('always schedules are dispatched at start and kept alive by a watchdog', async () => {
    const h = harness({ automations: false });
    h.p.scheduler.create({
      name: 'listener',
      spec: { kind: 'always' },
      action: { type: 'app_cycle', connection_id: 'conn-2' },
      owner: 'app',
      app_id: 'discord',
    });
    h.p.start();
    await h.clock.advanceAsync(0);
    expect(jobsOf(h, JOB_TYPES.appCycle)).toHaveLength(1);
    await h.jobs.drain().catch(() => undefined); // no handler registered: leave it
    await h.clock.advanceAsync(5 * MIN);
    const runs = h.db.prepare<{ n: number }>("SELECT COUNT(*) AS n FROM schedule_runs WHERE status = 'ok'").get()!.n;
    expect(runs).toBe(2);
  });

  it('reminders run once in their thread and notify the user', async () => {
    const h = harness(opts);
    h.agent.autoFinish = { status: 'ok' };
    const side = h.agent.createThread({ kind: 'side', title: 'trip' });
    const s = h.p.scheduler.reminder({ text: 'Call the dentist', at: T0 + 2 * HOUR, thread_id: side.id });
    expect(s).toMatchObject({ kind: 'once', next_run_at: T0 + 2 * HOUR, owner: 'user' });
    await h.clock.advanceAsync(2 * HOUR);
    await h.p.scheduler.whenIdle();
    expect(h.agent.runs).toHaveLength(1);
    expect(h.agent.runs[0]).toMatchObject({ threadId: side.id, trigger: 'schedule' });
    expect(h.agent.runs[0]!.seed[0]!.content).toContain('Call the dentist');
    expect(h.notifier.sent).toEqual([
      expect.objectContaining({ title: 'Reminder', body: 'Call the dentist', tag: `reminder:${s.id}` }),
    ]);
    expect(h.p.scheduler.get(s.id)!.next_run_at).toBeNull();
  });

  it('recovers runs interrupted by a restart and validates specs', () => {
    const h = harness({ automations: false });
    const s = h.p.scheduler.create({
      name: 'x',
      owner: 'system',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'job', job: 'test.x' },
    });
    h.db.prepare("UPDATE schedules SET last_status = 'running' WHERE id = ?").run(s.id);
    h.db
      .prepare(
        "INSERT INTO schedule_runs(id, schedule_id, trigger, status, started_at) VALUES ('r1', ?, 'timer', 'running', ?)",
      )
      .run(s.id, T0);
    h.p.start();
    expect(h.p.scheduler.get(s.id)!.last_status).toBe('error');
    expect(h.p.scheduler.runs(s.id)[0]).toMatchObject({ status: 'error', error: 'interrupted by restart' });

    const bad = (spec: unknown) => () =>
      h.p.scheduler.create({ name: 'bad', owner: 'system', spec: spec as never, action: { type: 'job', job: 'j' } });
    expect(bad({ kind: 'cron', expr: 'nope' })).toThrow(ScheduleValidationError);
    expect(bad({ kind: 'cron', expr: '* * * * * *' })).toThrow(ScheduleValidationError);
    // A valid cron that never falls on an allowed day never fires.
    expect(bad({ kind: 'cron', expr: '0 9 * * 1', allowed_days: ['tue'] })).toThrow(/never fires/);
    expect(bad({ kind: 'interval', every: '5s' })).toThrow(ScheduleValidationError);
    expect(bad({ kind: 'interval', every: '999999d' })).toThrow(ScheduleValidationError);
    expect(bad({ kind: 'times', run_times: ['25:00'] })).toThrow(ScheduleValidationError);
    expect(bad({ kind: 'times', run_times: ['09:00'], allowed_days: ['mon'], forbidden_days: ['mon'] })).toThrow(
      ScheduleValidationError,
    );

    // HI-7: owner === 'user' rejects job, app_cycle, and spec kind 'always'.
    expect(() =>
      h.p.scheduler.create({
        name: 'user-job',
        spec: { kind: 'interval', every: '1h' },
        action: { type: 'job', job: 'system.backup' },
      }),
    ).toThrow(ScheduleValidationError);
    expect(() =>
      h.p.scheduler.create({
        name: 'user-always',
        spec: { kind: 'always' },
        action: { type: 'prompt', prompt: 'spam' },
      }),
    ).toThrow(ScheduleValidationError);
    const userSched = h.p.scheduler.create({
      name: 'ok',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'prompt', prompt: 'hi' },
    });
    expect(() => h.p.scheduler.update(userSched.id, { spec: { kind: 'always' } })).toThrow(ScheduleValidationError);
    expect(() => h.p.scheduler.update(userSched.id, { action: { type: 'job', job: 'x' } })).toThrow(
      ScheduleValidationError,
    );
  });

  it('staggers multiple overdue schedules in rearmAll() to avoid catch-up storms (MD-4)', async () => {
    const h = harness({ automations: false });
    h.p.scheduler.create({
      name: 'a',
      owner: 'system',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'job', job: 'test.stagger.a' },
    });
    h.p.scheduler.create({
      name: 'b',
      owner: 'system',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'job', job: 'test.stagger.b' },
    });
    h.clock.advance(2 * HOUR);
    h.p.start();
    await h.clock.advanceAsync(0);
    await settle();
    expect(jobsOf(h, 'test.stagger.a')).toHaveLength(1);
    expect(jobsOf(h, 'test.stagger.b')).toHaveLength(0);
    await h.clock.advanceAsync(2_000);
    await settle();
    expect(jobsOf(h, 'test.stagger.b')).toHaveLength(1);
  });

  it('disabling, re-enabling and changing the cadence reschedule from now', async () => {
    const h = harness(opts);
    const s = h.p.scheduler.create({
      name: 'x',
      owner: 'system',
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'job', job: 'test.x' },
    });
    const off = h.p.scheduler.update(s.id, { enabled: false });
    expect(off.next_run_at).toBeNull();
    await h.clock.advanceAsync(3 * HOUR);
    expect(jobsOf(h, 'test.x')).toHaveLength(0);
    const on = h.p.scheduler.update(s.id, { enabled: true, spec: { kind: 'interval', every: '30m' } });
    expect(on.next_run_at).toBe(h.clock.now() + 30 * MIN);
  });

  it('re-arms when the timezone changes', () => {
    const h = harness(opts);
    const s = h.p.scheduler.create({
      name: 'morning',
      owner: 'system',
      spec: { kind: 'times', run_times: ['18:00'] },
      action: { type: 'job', job: 'test.tz' },
    });
    expect(s.next_run_at).toBe(utc(8, 18));
    h.settings.set('timezone', 'Europe/Berlin');
    expect(h.p.scheduler.get(s.id)!.next_run_at).toBe(utc(8, 17));
  });
});
