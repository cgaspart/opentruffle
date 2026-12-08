import { JOB_TYPES } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { stateGet } from '../src/context.js';
import { EPISODE_DECAY, nextSunday0200 } from '../src/weekly-review.js';
import { addNode, axisVec, DAY, entryOf, fakeCards, type Harness, harness, isReview } from './helpers.js';

const isSummary = (c: { system: string }) => c.system.includes('entity cards');
const isWorkflow = (c: { system: string }) => c.system.includes('repeated manual workflows');
const noDecisions = { retire: [], merge_entities: [] };

function quietLlm(h: Harness) {
  h.chat.on(isReview, () => noDecisions);
  h.chat.on(isSummary, () => ({ summaries: [] }));
  h.chat.on(isWorkflow, () => ({ proposals: [] }));
}

describe('nextSunday0200', () => {
  it('finds the next Sunday 02:00 in the user timezone', () => {
    // 2026-12-08 is a Tuesday.
    expect(nextSunday0200(Date.UTC(2026, 11, 8, 12), 'UTC')).toBe(Date.UTC(2026, 11, 13, 2));
    // Exactly at the run time: the following week.
    expect(nextSunday0200(Date.UTC(2026, 11, 13, 2), 'UTC')).toBe(Date.UTC(2026, 11, 20, 2));
    // Sunday 01:00 UTC is before 02:00: today.
    expect(nextSunday0200(Date.UTC(2026, 11, 13, 1), 'UTC')).toBe(Date.UTC(2026, 11, 13, 2));
    // New York is UTC-5 in December: 02:00 local = 07:00 UTC.
    expect(nextSunday0200(Date.UTC(2026, 11, 8, 12), 'America/New_York')).toBe(Date.UTC(2026, 11, 13, 7));
    // Tokyo (UTC+9): Sunday 02:00 local is Saturday 17:00 UTC.
    expect(nextSunday0200(Date.UTC(2026, 11, 8, 12), 'Asia/Tokyo')).toBe(Date.UTC(2026, 11, 12, 17));
  });
});

describe('weekly review', () => {
  it('hygiene: retires expired rows and decays stale episodes', async () => {
    const h = harness();
    quietLlm(h);
    const { repo, weeklyReview } = h.memory;
    const now = h.clock.now();
    const expired = repo.createMemory({
      text: 'Conference badge pickup at hall B',
      created_by: 'agent',
      trust: 'agent',
      valid_to: now + 2 * DAY,
    });
    const decays = repo.createMemory({
      text: 'Hiked Ben Nevis',
      kind: 'episode',
      created_by: 'agent',
      trust: 'agent',
      confidence: 0.8,
    });
    const dies = repo.createMemory({
      text: 'Lunch at Dishoom',
      kind: 'episode',
      created_by: 'agent',
      trust: 'agent',
      confidence: 0.32,
    });
    const fact = repo.createMemory({
      text: 'Owns a road bike',
      kind: 'fact',
      created_by: 'agent',
      trust: 'agent',
      confidence: 0.8,
    });
    const prof = entryOf(repo.setProfile('conference', 'KubeCon', { trust: 'agent' }));
    h.db.prepare('UPDATE profile_entries SET valid_to = ? WHERE id = ?').run(now + DAY, prof.id);
    h.clock.advance(100 * DAY);

    const r = await weeklyReview.run();
    expect(r.retired.memory).toBe(2);
    expect(r.retired.profile).toBe(1);
    expect(r.decayed).toBe(1);
    const ex = repo.getMemory(expired.id)!;
    expect(ex.retired_at).toBe(h.clock.now());
    expect(ex.valid_to).toBe(now + 2 * DAY); // validity end kept
    expect(repo.getMemory(decays.id)!.confidence).toBeCloseTo(0.8 * EPISODE_DECAY);
    expect(repo.getMemory(decays.id)!.retired_at).toBeNull();
    expect(repo.getMemory(dies.id)!.retired_at).not.toBeNull();
    expect(repo.getMemory(fact.id)!.confidence).toBeCloseTo(0.8);
    expect(repo.getProfile(prof.id)!.retired_at).not.toBeNull();
    expect(stateGet(h.memory.ctx, 'weekly_review:last')).toMatchObject({ decayed: 1 });
  });

  it('merges duplicate entities by shared alias and by name embedding', async () => {
    const h = harness();
    quietLlm(h);
    const { entities, writer, weeklyReview } = h.memory;
    const bob = entities.resolve({ kind: 'person', name: 'Bob Smith', aliases: ['Bobby'] }).entity;
    h.clock.advance(1000);
    const robert = entities.resolve({ kind: 'person', name: 'Robert Smith' }).entity;
    // A later import gave Robert Bob's full name as an alias (and the same nickname).
    h.db.prepare('INSERT INTO entity_aliases(alias_norm, entity_id) VALUES (?, ?)').run('bob smith', robert.id);
    h.db.prepare('INSERT INTO entity_aliases(alias_norm, entity_id) VALUES (?, ?)').run('bobby', robert.id);
    const acme = entities.resolve({ kind: 'org', name: 'Acme Corp' }, axisVec(3)).entity;
    h.clock.advance(1000);
    const acme2 = entities.resolve({ kind: 'org', name: 'ACME Corporation' }).entity;
    entities.storeEmbedding(acme2.id, axisVec(3, 4, 0.1));
    const place = entities.resolve({ kind: 'place', name: 'Acme Plaza' }).entity;
    entities.storeEmbedding(place.id, axisVec(3, 4, 0.1)); // different kind: never merged
    const m = await writer.write({
      text: 'Robert Smith leads procurement',
      created_by: 'agent',
      trust: 'agent',
      entity_ids: [robert.id],
    });

    const r = await weeklyReview.run();
    expect(r.merged_entities).toBe(2);
    expect(entities.get(robert.id)).toBeUndefined();
    expect(entities.get(acme2.id)).toBeUndefined();
    expect(entities.get(place.id)).toBeDefined();
    const kept = entities.get(bob.id)!;
    expect(kept.aliases).toEqual(expect.arrayContaining(['Robert Smith']));
    expect(entities.findByAlias('robert smith').map((e) => e.id)).toEqual([bob.id]);
    expect(h.memory.repo.getMemory(m.memory!.id)!.entity_ids).toEqual([bob.id]);
    expect(entities.findByAlias('acme corporation').map((e) => e.id)).toEqual([acme.id]);
  });

  it('does not merge different people who only share a first name', async () => {
    const h = harness();
    quietLlm(h);
    const { entities, weeklyReview } = h.memory;
    const chen = entities.resolve({ kind: 'person', name: 'Sarah Chen', aliases: ['Sarah'] }).entity;
    const lee = entities.resolve({ kind: 'person', name: 'Sarah Lee', aliases: ['Sarah'] }).entity;
    expect(lee.id).not.toBe(chen.id);
    expect(
      entities
        .findByAlias('sarah')
        .map((e) => e.id)
        .sort(),
    ).toEqual([chen.id, lee.id].sort());
    const r = await weeklyReview.run();
    expect(r.merged_entities).toBe(0);
    expect(entities.get(chen.id)).toBeDefined();
    expect(entities.get(lee.id)).toBeDefined();
  });

  it('LLM review retires agent rows, skips user-trust rows and only touches its own batch', async () => {
    const h = harness();
    const { repo, insights, entities, weeklyReview } = h.memory;
    const stale = repo.createMemory({ text: 'Looking for a flat in Hackney', created_by: 'agent', trust: 'agent' });
    const userRow = repo.createMemory({ text: 'Vegetarian since 2015', created_by: 'user', trust: 'user' });
    const fine = repo.createMemory({ text: 'Plays five-a-side on Wednesdays', created_by: 'agent', trust: 'agent' });
    const prof = entryOf(repo.setProfile('current_project', 'Atlas', { trust: 'agent' }));
    const userProf = entryOf(repo.setProfile('home_city', 'London', { trust: 'user' }));
    const ins = insights.create({ text: 'Send drafts before 9am', scope: 'global' }, { kind: 'feedback' });
    const e1 = entities.resolve({ kind: 'project', name: 'Atlas' }).entity;
    const e2 = entities.resolve({ kind: 'project', name: 'Project Atlas v2' }).entity;
    const batches: string[] = [];
    h.chat.on(isReview, (c) => {
      const section = /## Batch: (\w+)/.exec(c.user)![1]!;
      batches.push(section);
      if (section === 'memories') {
        expect(c.user).toContain(`[m:${stale.id}]`);
        expect(c.user).toContain('trust user');
        return {
          retire: [
            { type: 'memory', id: stale.id, reason: 'moved already' },
            { type: 'memory', id: userRow.id, reason: 'old' },
            { type: 'profile', id: prof.id, reason: 'not in this batch' },
          ],
          merge_entities: [],
        };
      }
      if (section === 'profile')
        return {
          retire: [
            { type: 'profile', id: prof.id, reason: 'project ended' },
            { type: 'profile', id: userProf.id, reason: 'unsure' },
          ],
          merge_entities: [],
        };
      if (section === 'insights')
        return { retire: [{ type: 'insight', id: ins.id, reason: 'contradicted' }], merge_entities: [] };
      return { retire: [], merge_entities: [{ keep: e1.id, merge: e2.id, reason: 'same project' }] };
    });
    h.chat.on(isSummary, () => ({ summaries: [] }));

    const r = await weeklyReview.run();
    expect(batches).toEqual(['memories', 'profile', 'insights', 'entities']);
    expect(r.llm_batches).toBe(4);
    expect(r.retired).toEqual({ memory: 1, profile: 1, insight: 1 });
    expect(r.skipped_user_trust).toBe(2);
    expect(r.merged_entities).toBe(1);
    expect(repo.getMemory(stale.id)!.retired_at).not.toBeNull();
    expect(repo.getMemory(stale.id)!.retire_reason).toBe('review: moved already');
    expect(repo.getMemory(userRow.id)!.retired_at).toBeNull();
    expect(repo.getMemory(fine.id)!.retired_at).toBeNull();
    expect(repo.getProfile(prof.id)!.retired_at).not.toBeNull();
    expect(repo.getProfile(userProf.id)!.retired_at).toBeNull();
    expect(insights.get(ins.id)!.retired_at).not.toBeNull();
    expect(h.memory.insightChanges({}).at(-1)).toMatchObject({ op: 'retire', cause_kind: 'review' });
    expect(entities.get(e2.id)).toBeUndefined();
    const skipped = h.db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'review.skip_user_trust'")
      .get() as {
      n: number;
    };
    expect(skipped.n).toBe(2);
  });

  it('a failing LLM batch does not abort the review', async () => {
    const h = harness();
    const { repo, weeklyReview } = h.memory;
    repo.createMemory({ text: 'Something', created_by: 'agent', trust: 'agent' });
    h.chat.fail = true;
    const r = await weeklyReview.run();
    expect(r.llm_batches).toBe(1);
    expect(r.retired.memory).toBe(0);
  });

  it('refreshes summaries of entities whose memories changed', async () => {
    const h = harness();
    const { writer, entities, weeklyReview } = h.memory;
    await writer.write({
      text: 'Marta Ruiz is the design lead on Atlas',
      created_by: 'agent',
      trust: 'agent',
      entities: [{ kind: 'person', name: 'Marta Ruiz' }],
    });
    h.chat.on(isReview, () => noDecisions);
    h.chat.on(isSummary, (c) => {
      const id = /### \[(\S+)\] Marta Ruiz/.exec(c.user)![1]!;
      expect(c.user).toContain('- Marta Ruiz is the design lead on Atlas');
      return {
        summaries: [
          { id, summary: 'Design lead on the Atlas project.' },
          { id: 'bogus', summary: 'x' },
        ],
      };
    });
    const r = await weeklyReview.run();
    expect(r.summaries).toBe(1);
    const marta = entities.findByAlias('marta ruiz')[0]!;
    expect(marta.summary).toBe('Design lead on the Atlas project.');
    // Nothing changed since: no new summary call.
    h.clock.advance(1000);
    const calls = h.chat.calls.filter(isSummary).length;
    await weeklyReview.run();
    expect(h.chat.calls.filter(isSummary).length).toBe(calls);
  });

  it('mines repeated manual workflows and proposes an automation card once', async () => {
    const cards = fakeCards();
    const h = harness({ cards });
    quietLlm(h);
    h.chat.clear();
    h.chat.on(isReview, () => noDecisions);
    h.chat.on(isSummary, () => ({ summaries: [] }));
    let patternId = '';
    h.chat.on(isWorkflow, (c) => {
      patternId = /pattern_id=(\w+)/.exec(c.user)![1]!;
      expect(c.user).toContain('Tools: calendar_list → email_send');
      expect(c.user).toContain('Seen on 3 days');
      expect(c.user).toContain('- send my agenda to the team');
      return {
        proposals: [
          {
            pattern_id: patternId,
            title: 'Email the team your agenda every weekday',
            body: 'You asked for this on 3 days.',
            prompt: "Email today's calendar to the team",
            schedule: { kind: 'times', run_times: ['08:30'] },
          },
        ],
      };
    });
    const start = h.clock.now();
    for (let day = 0; day < 3; day++) {
      const at = start + day * DAY;
      const run = `run-${day}`;
      h.db
        .prepare("INSERT INTO runs(id, thread_id, trigger, status, started_at) VALUES (?, 0, 'user', 'ok', ?)")
        .run(run, at);
      addNode(h, { content: 'send my agenda to the team', created_at: at });
      addNode(h, {
        role: 'assistant',
        kind: 'tool_call',
        run_id: run,
        data: { name: 'calendar_list' },
        content: '',
        created_at: at + 1,
      });
      addNode(h, {
        role: 'assistant',
        kind: 'tool_call',
        run_id: run,
        data: { name: 'memory_search' },
        content: '',
        created_at: at + 2,
      });
      addNode(h, {
        role: 'assistant',
        kind: 'tool_call',
        run_id: run,
        data: { name: 'app_call', args: { tool: 'email_send' } },
        content: '',
        created_at: at + 3,
      });
    }
    // A proactive run with the same tools does not count.
    h.db.prepare("INSERT INTO runs(id, thread_id, trigger, status) VALUES ('p1', 0, 'proactive', 'ok')").run();
    addNode(h, { role: 'assistant', kind: 'tool_call', run_id: 'p1', data: { name: 'calendar_list' }, content: '' });
    h.clock.advance(3 * DAY);

    const r = await h.memory.weeklyReview.run();
    expect(r.proposals).toBe(1);
    expect(cards.drafts).toHaveLength(1);
    const card = cards.drafts[0]!;
    expect(card.kind).toBe('action');
    expect(card.dedupe_key).toBe(`memory.workflow:${patternId}`);
    const automate = (card.actions ?? []).find((a) => a.id === 'automate') as {
      tool?: string;
      args?: Record<string, unknown>;
    };
    expect(automate.tool).toBe('schedule_create');
    expect(automate.args).toMatchObject({ spec: { kind: 'times', run_times: ['08:30'] }, action: { type: 'prompt' } });

    await h.memory.weeklyReview.run();
    expect(cards.drafts).toHaveLength(1);
  });

  it('runs as a job and self-schedules when enabled', async () => {
    const h = harness({ scheduleWeeklyReview: true });
    quietLlm(h);
    const queued = h.jobs.list({ type: JOB_TYPES.memoryWeeklyReview });
    expect(queued).toHaveLength(1);
    expect(queued[0]!.run_at).toBe(Date.UTC(2026, 11, 13, 2));
    h.clock.set(Date.UTC(2026, 11, 13, 2));
    await h.jobs.drain();
    const all = h.jobs.list({ type: JOB_TYPES.memoryWeeklyReview });
    expect(all.find((j) => j.id === queued[0]!.id)!.state).toBe('done');
    const next = all.find((j) => j.state === 'queued')!;
    expect(next.run_at).toBe(Date.UTC(2026, 11, 20, 2));
  });
});
