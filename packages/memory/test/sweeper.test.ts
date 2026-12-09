import { JOB_TYPES } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { literalRewrite } from '../src/sweeper.js';
import { type ChatCall, DAY, entryOf, harness, isSweeper } from './helpers.js';

/** Parse the sweeper's per-candidate prompt. */
function target(c: ChatCall) {
  const type = /target_type=(\w+)/.exec(c.user)![1]!;
  const id = /target_id=(\S+)/.exec(c.user)![1]!;
  const text = /^Text: (.*)$/m.exec(c.user)![1]!;
  return { type, id, text };
}

describe('literalRewrite', () => {
  it('replaces case-insensitively and reports no match', () => {
    expect(literalRewrite('Call ANNA on Sunday', 'anna', 'Ana')).toBe('Call Ana on Sunday');
    expect(literalRewrite('Call Bob', 'anna', 'Ana')).toBeNull();
    expect(literalRewrite('cost is $5 (approx)', '$5 (approx)', '$6')).toBe('cost is $6');
  });

  it('replaces whole words only, never a fragment of a longer word', () => {
    expect(literalRewrite('Annual plan', 'Ann', 'Anne')).toBeNull();
    expect(literalRewrite('Ann signed the Annual plan; ask Ann.', 'ann', 'Anne')).toBe(
      'Anne signed the Annual plan; ask Anne.',
    );
    expect(literalRewrite("Ann's flat is in Köln, not Kölnerstadt", 'Köln', 'Bonn')).toBe(
      "Ann's flat is in Bonn, not Kölnerstadt",
    );
    expect(literalRewrite('Room 12 is free, room 120 is not', '12', '14')).toBe('Room 14 is free, room 120 is not');
  });
});

describe('sweeper', () => {
  it('rewrites stale memories, profile entries and insights ADD-only as corrections', async () => {
    const h = harness();
    const { repo, insights, indexer, sweeper, retriever } = h.memory;
    const t0 = h.clock.now();
    const m1 = repo.createMemory({ text: 'Sister Anna lives in Madrid', created_by: 'agent', trust: 'agent' });
    const m2 = repo.createMemory({ text: "Anna's birthday is on 4 June", created_by: 'user', trust: 'user' });
    const keep = repo.createMemory({
      text: 'Anna Karenina is on the reading list',
      created_by: 'agent',
      trust: 'agent',
    });
    const unrelated = repo.createMemory({ text: 'Dentist appointment on Friday', created_by: 'agent', trust: 'agent' });
    const p = entryOf(repo.setProfile('sister_name', 'Anna', { trust: 'user' }));
    const ins = insights.create(
      { text: 'Remind the user to call sister Anna on Sundays', scope: 'global' },
      { kind: 'observation' },
    );
    await indexer.embedPending();
    h.clock.advance(DAY);

    h.chat.on(isSweeper, (c) => {
      const t = target(c);
      expect(c.user).toContain('Correction: "sister Anna" is wrong; the truth is "sister Ana".');
      if (t.text.includes('Karenina') || t.text.includes('Dentist'))
        return { target_type: t.type, target_id: t.id, action: 'no_change', reason: 'not about the sister' };
      return { target_type: t.type, target_id: t.id, action: 'rewrite', new_text: t.text.replace(/Anna/g, 'Ana') };
    });
    const changes = await sweeper.sweep({
      old: 'sister Anna',
      new: 'sister Ana',
      source_node_ids: [42],
      trust: 'user',
    });
    const byId = new Map(changes.map((c) => [c.target_id, c]));

    // Literal and semantic candidates were all considered.
    expect(byId.get(m1.id)!.action).toBe('rewrite');
    expect(byId.get(p.id)!.action).toBe('rewrite');
    expect(byId.get(ins.id)!.action).toBe('rewrite');
    expect(byId.get(keep.id)?.action ?? 'no_change').toBe('no_change');
    expect(byId.get(unrelated.id)?.action ?? 'no_change').toBe('no_change');

    const head1 = repo.headMemory(m1.id)!;
    expect(head1.text).toBe('Sister Ana lives in Madrid');
    expect(head1.valid_from).toBe(t0); // corrected: the same interval, restated
    expect(head1.source_node_ids).toEqual([42]);
    const old1 = repo.getMemory(m1.id)!;
    expect(old1.retire_reason).toBe('corrected');
    expect(old1.superseded_by).toBe(head1.id);
    if (byId.get(m2.id)) expect(repo.headMemory(m2.id)!.text).toBe("Ana's birthday is on 4 June");
    expect(repo.activeProfileByKey('sister_name')!.value).toBe('Ana');
    expect(repo.getProfile(p.id)!.retired_at).not.toBeNull();
    expect(insights.get(ins.id)!.text).toBe('Remind the user to call sister Ana on Sundays');
    const change = h.memory.insightChanges({}).find((c) => c.insight_id === ins.id && c.op === 'update')!;
    expect(change.cause_kind).toBe('correction');
    expect(change.cause_node_ids).toEqual([42]);

    // The wrong statement is gone even from historical queries.
    await indexer.embedPending();
    const past = await retriever.search('sister Anna Madrid', { types: ['memory'], as_of: t0 + 1000 });
    expect(past.map((i) => i.text)).not.toContain('Sister Anna lives in Madrid');
    expect(past.map((i) => i.owner.id)).toContain(head1.id);
    expect(h.events.some((e) => e.type === 'memory.changed')).toBe(true);
  });

  it('falls back to a literal rewrite when the LLM is unavailable', async () => {
    const h = harness();
    const { repo, sweeper } = h.memory;
    const m = repo.createMemory({ text: 'Works at Initech in Austin', created_by: 'agent', trust: 'agent' });
    const other = repo.createMemory({ text: 'Visited Austin for SXSW', created_by: 'agent', trust: 'agent' });
    await h.memory.indexer.embedPending();
    h.chat.fail = true;
    const changes = await sweeper.sweep({ old: 'Initech', new: 'Initrode', trust: 'user' });
    expect(changes.find((c) => c.target_id === m.id)).toMatchObject({
      action: 'rewrite',
      new_text: 'Works at Initrode in Austin',
    });
    expect(changes.find((c) => c.target_id === other.id)?.action ?? 'no_change').toBe('no_change');
    expect(repo.headMemory(m.id)!.text).toBe('Works at Initrode in Austin');
    expect(repo.headMemory(other.id)!.id).toBe(other.id);
  });

  it('the literal fallback leaves memories that only contain the old text inside another word', async () => {
    const h = harness();
    const { repo, sweeper } = h.memory;
    const plan = repo.createMemory({ text: 'The Annual plan is due in March', created_by: 'agent', trust: 'agent' });
    const ann = repo.createMemory({ text: 'Ann runs the design team', created_by: 'agent', trust: 'agent' });
    await h.memory.indexer.embedPending();
    h.chat.fail = true;
    await sweeper.sweep({ old: 'Ann', new: 'Anne', trust: 'user' });
    expect(repo.headMemory(plan.id)!.text).toBe('The Annual plan is due in March');
    expect(repo.headMemory(plan.id)!.id).toBe(plan.id);
    expect(repo.headMemory(ann.id)!.text).toBe('Anne runs the design team');
  });

  it('does not fall back to a literal rewrite when the sweep is stopped mid-verdict', async () => {
    const h = harness();
    const { repo, sweeper } = h.memory;
    const m = repo.createMemory({ text: 'Works at Initech in Austin', created_by: 'agent', trust: 'agent' });
    await h.memory.indexer.embedPending();
    const stop = new AbortController();
    h.chat.on(isSweeper, () => {
      stop.abort();
      throw new Error('aborted');
    });
    const changes = await sweeper.sweep({ old: 'Initech', new: 'Initrode', trust: 'user' }, { signal: stop.signal });
    expect(changes.find((c) => c.target_id === m.id)?.action ?? 'no_change').toBe('no_change');
    expect(repo.headMemory(m.id)!.id).toBe(m.id);
    expect(repo.headMemory(m.id)!.text).toBe('Works at Initech in Austin');
  });

  it('retire verdicts retract the row; external corrections cannot touch user rows', async () => {
    const h = harness();
    const { repo, sweeper } = h.memory;
    const wrong = repo.createMemory({ text: 'Allergic to penicillin', created_by: 'agent', trust: 'agent' });
    const user = repo.createMemory({ text: 'Penicillin was prescribed in 2019', created_by: 'user', trust: 'user' });
    await h.memory.indexer.embedPending();
    h.chat.on(isSweeper, (c) => {
      const t = target(c);
      return { target_type: t.type, target_id: t.id, action: t.id === wrong.id ? 'retire' : 'rewrite', new_text: 'x' };
    });
    const ext = await sweeper.sweep({ old: 'penicillin', new: 'amoxicillin', trust: 'external' });
    expect(ext.find((c) => c.target_id === user.id)!.action).toBe('blocked');
    expect(ext.find((c) => c.target_id === wrong.id)!.action).toBe('blocked'); // agent rows too
    expect(repo.headMemory(user.id)!.id).toBe(user.id);
    expect(h.chat.calls).toHaveLength(0);

    const agent = await sweeper.sweep({ old: 'penicillin', new: 'amoxicillin', trust: 'agent' });
    expect(agent.find((c) => c.target_id === wrong.id)!.action).toBe('retire');
    const r = repo.getMemory(wrong.id)!;
    expect(r.retire_reason).toBe('corrected');
    expect(r.valid_to).toBeNull(); // retracted, not closed
  });

  it('runs as the memory.sweep job', async () => {
    const h = harness();
    const { repo } = h.memory;
    const m = repo.createMemory({ text: 'Flight lands at Gatwick', created_by: 'agent', trust: 'agent' });
    h.chat.on(isSweeper, (c) => {
      const t = target(c);
      return { target_type: t.type, target_id: t.id, action: 'rewrite', new_text: 'Flight lands at Heathrow' };
    });
    h.jobs.enqueue(JOB_TYPES.memorySweep, { old: 'Gatwick', new: 'Heathrow', source_node_ids: [], trust: 'user' });
    await h.jobs.drain();
    expect(h.jobs.list({ type: JOB_TYPES.memorySweep })[0]!.state).toBe('done');
    expect(repo.headMemory(m.id)!.text).toBe('Flight lands at Heathrow');
    expect(repo.headMemory(m.id)!.trust).toBe('user');
  });
});
