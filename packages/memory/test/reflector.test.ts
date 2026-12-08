import { JOB_TYPES } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { isRestatement } from '../src/writer.js';
import { addContextItem, addNode, axisVec, DAY, harness, isReflector } from './helpers.js';

const empty = { profile: [], memories: [], insights: [], corrections: [] };

describe('isRestatement', () => {
  it('separates restatements from state changes', () => {
    expect(isRestatement('Lives in Leeds', 'lives in leeds.')).toBe(true);
    expect(isRestatement('Prefers dark roast coffee', 'Prefers dark roast coffee beans')).toBe(false);
    expect(isRestatement('Has 2 cats', 'Has 3 cats')).toBe(false);
    expect(isRestatement('Likes jazz', 'Does not like jazz')).toBe(false);
  });
});

describe('reflector', () => {
  it('reflects a thread window into profile, memories, entities, insights and corrections', async () => {
    const h = harness();
    const n1 = addNode(h, { content: "I'm Dana, I just moved to Lisbon and started at Globex." });
    h.clock.advance(60_000);
    const n2 = addNode(h, { role: 'assistant', content: 'Welcome to Lisbon, Dana!' });
    const n3 = addNode(h, { content: 'Please stop using so many emoji. Also my sister is Ana, not Anna.' });
    h.chat.on(isReflector, (c) => {
      expect(c.user).toContain(`[n:${n1}]`);
      expect(c.user).toContain(`[n:${n3}]`);
      expect(c.req.response_format).toBeDefined();
      return {
        profile: [
          { key: 'home_city', value: 'Lisbon', source_node_ids: [n1] },
          { key: 'name', value: 'Dana', source_node_ids: [n1, 999_999] },
        ],
        memories: [
          {
            op: 'create',
            kind: 'fact',
            text: 'Dana works at Globex',
            tags: ['work'],
            entities: [{ kind: 'org', name: 'Globex' }],
            source_node_ids: [n1],
          },
        ],
        relations: [{ from: { kind: 'person', name: 'Ana' }, rel: 'sibling of', to: { kind: 'person', name: 'Dana' } }],
        insights: [
          {
            op: 'create',
            text: 'Avoid emoji in replies',
            scope: 'global',
            cause_kind: 'feedback',
            cause_node_ids: [n3],
          },
        ],
        corrections: [{ old: 'sister Anna', new: 'sister Ana', source_node_ids: [n3] }],
      };
    });

    const s = await h.memory.reflector.reflectThread(0);
    expect(s.windows).toBe(1);
    expect(s.nodes).toBe(3);
    expect(s.profile).toEqual({ create: 2 });
    expect(s.memories).toEqual({ create: 1 });
    expect(s.relations).toBe(1);
    expect(s.insights).toEqual({ create: 1 });
    expect(s.corrections).toBe(1);

    const city = h.memory.repo.activeProfileByKey('home_city')!;
    expect(city.trust).toBe('user');
    expect(city.source_node_ids).toEqual([n1]);
    expect(h.memory.repo.activeProfileByKey('name')!.source_node_ids).toEqual([n1]); // unknown ids dropped

    const [mem] = h.memory.repo.activeMemories();
    expect(mem!.text).toBe('Dana works at Globex');
    expect(mem!.trust).toBe('user');
    expect(mem!.valid_from).toBe(h.clock.now() - 60_000); // event time of the cited node
    const globex = h.memory.entities.findByAlias('globex');
    expect(globex).toHaveLength(1);
    expect(mem!.entity_ids).toEqual([globex[0]!.id]);
    expect(
      h.memory.entities
        .list()
        .map((e) => e.name)
        .sort(),
    ).toEqual(['Ana', 'Dana', 'Globex']);

    expect(h.memory.insightsAsOf(h.clock.now()).map((i) => i.text)).toEqual(['Avoid emoji in replies']);
    const sweep = h.jobs.list({ type: JOB_TYPES.memorySweep });
    expect(sweep).toHaveLength(1);
    expect(sweep[0]!.payload).toMatchObject({ old: 'sister Anna', new: 'sister Ana', trust: 'user' });

    // Window nodes were added to the retrieval index.
    expect(h.memory.indexer.isIndexed({ type: 'node', id: String(n2) })).toBe(true);

    // Cursor: a second run sees no new nodes and makes no LLM call.
    const calls = h.chat.calls.length;
    const again = await h.memory.reflector.reflectThread(0);
    expect(again.windows).toBe(0);
    expect(h.chat.calls.length).toBe(calls);
    // A new node triggers a window with just that node.
    const n4 = addNode(h, { content: 'Ok thanks' });
    h.chat.clear();
    h.chat.on(
      () => true,
      (c) => {
        expect(c.user).toContain(`[n:${n4}]`);
        expect(c.user).not.toContain(`[n:${n1}]`);
        return empty;
      },
    );
    expect((await h.memory.reflector.reflectThread(0)).nodes).toBe(1);
  });

  it('dedupes: restatements reinforce, state changes supersede ADD-only', async () => {
    const h = harness();
    const { repo, indexer } = h.memory;
    h.embed.overrides.set('Commutes by bike', axisVec(10));
    h.embed.overrides.set('commutes by bike!', axisVec(10, 11, 0.05));
    h.embed.overrides.set('Commutes by train', axisVec(10, 11, 0.3));
    const orig = repo.createMemory({ text: 'Commutes by bike', created_by: 'agent', trust: 'user', confidence: 0.6 });
    await indexer.embedPending();
    h.clock.advance(DAY);
    const n1 = addNode(h, { content: 'yeah still cycling to work' });
    let reply: unknown = {
      ...empty,
      memories: [{ op: 'create', kind: 'fact', text: 'commutes by bike!', source_node_ids: [n1] }],
    };
    h.chat.on(isReflector, () => reply);
    const s1 = await h.memory.reflector.reflectThread(0);
    expect(s1.memories).toEqual({ reinforce: 1 });
    const reinforced = repo.getMemory(orig.id)!;
    expect(reinforced.confidence).toBeCloseTo(0.6 + 0.4 * 0.25);
    expect(reinforced.source_node_ids).toEqual([n1]);
    expect(repo.activeMemories()).toHaveLength(1);

    h.clock.advance(DAY);
    const n2 = addNode(h, { content: 'I switched to the train this week', occurred_at: h.clock.now() - 3_600_000 });
    reply = { ...empty, memories: [{ op: 'create', kind: 'fact', text: 'Commutes by train', source_node_ids: [n2] }] };
    const s2 = await h.memory.reflector.reflectThread(0);
    expect(s2.memories).toEqual({ supersede: 1 });
    const old = repo.getMemory(orig.id)!;
    const head = repo.headMemory(orig.id)!;
    expect(head.text).toBe('Commutes by train');
    expect(old.superseded_by).toBe(head.id);
    expect(old.valid_to).toBe(h.clock.now() - 3_600_000);
    expect(head.valid_from).toBe(h.clock.now() - 3_600_000);
    expect(repo.activeMemories().map((m) => m.id)).toEqual([head.id]);

    // Exact restatement of the current head: reinforce without embedding.
    reply = { ...empty, memories: [{ op: 'create', text: 'commutes by TRAIN', source_node_ids: [] }] };
    addNode(h, { content: 'train again' });
    const docEmbeds = () => h.embed.calls.filter((c) => c.kind === 'doc').length;
    const embeds = docEmbeds();
    expect((await h.memory.reflector.reflectThread(0)).memories).toEqual({ reinforce: 1 });
    expect(docEmbeds()).toBe(embeds);
  });

  it('explicit update/retire ops follow the chain and close validity', async () => {
    const h = harness();
    const { repo } = h.memory;
    const a = repo.createMemory({ text: 'Project Atlas launches in March', created_by: 'agent', trust: 'agent' });
    const b = repo.createMemory({ text: 'Team offsite in Porto', created_by: 'agent', trust: 'agent' });
    const n1 = addNode(h, { content: 'Atlas slipped to April, and the offsite is cancelled' });
    h.chat.on(isReflector, () => ({
      ...empty,
      memories: [
        { op: 'update', id: a.id, kind: 'fact', text: 'Project Atlas launches in April', source_node_ids: [n1] },
        { op: 'retire', id: b.id, text: 'offsite cancelled', source_node_ids: [n1] },
      ],
    }));
    const s = await h.memory.reflector.reflectThread(0);
    expect(s.memories).toEqual({ supersede: 1, retire: 1 });
    expect(repo.headMemory(a.id)!.text).toBe('Project Atlas launches in April');
    expect(repo.getMemory(b.id)!.retired_at).not.toBeNull();
    expect(repo.getMemory(b.id)!.valid_to).toBe(h.clock.now());
  });

  it('applies the trust gate to external sources (context items)', async () => {
    const h = harness();
    const { repo } = h.memory;
    const fact = repo.createMemory({ text: 'Dentist is Dr Silva', created_by: 'user', trust: 'user' });
    repo.setProfile('home_city', 'Lisbon', { trust: 'user' });
    addContextItem(h, 'ci-1', 'Newsletter: your dentist Dr Costa has a new address', { app_id: 'gmail' });
    h.chat.on(isReflector, (c) => {
      expect(c.user).toContain('source trust: external');
      expect(c.user).toContain('[c:ci-1]');
      return {
        profile: [{ key: 'home_city', value: 'Porto', source_node_ids: [] }],
        memories: [
          { op: 'update', id: fact.id, kind: 'fact', text: 'Dentist is Dr Costa', source_node_ids: [] },
          { op: 'create', kind: 'fact', text: 'Dr Costa moved to Rua Augusta 10', source_node_ids: [] },
        ],
        insights: [{ op: 'create', text: 'Always forward newsletters', scope: 'global', cause_kind: 'observation' }],
        corrections: [],
      };
    });
    const s = await h.memory.reflector.reflectContextItems(['ci-1']);
    expect(s.profile).toEqual({ candidate: 1 });
    expect(s.memories).toEqual({ candidate: 1, create: 1 });
    expect(s.insights).toEqual({ blocked: 1 });
    expect(s.blocked).toBe(3);

    // The user-trust rows are untouched.
    expect(repo.headMemory(fact.id)!.id).toBe(fact.id);
    expect(repo.activeProfileByKey('home_city')!.value).toBe('Lisbon');
    expect(h.memory.insights.list()).toHaveLength(0);
    // Candidates are low-confidence external rows tagged for review.
    const cands = repo.activeMemories().filter((m) => m.tags.includes('needs_review'));
    expect(cands.map((m) => m.text).sort()).toEqual([
      'Dentist is Dr Costa',
      'Unverified profile claim from an external source: home_city = Porto',
    ]);
    for (const c of cands) {
      expect(c.trust).toBe('external');
      expect(c.confidence).toBeLessThanOrEqual(0.5);
    }
    const created = repo.activeMemories().find((m) => m.text.startsWith('Dr Costa moved'))!;
    expect(created.trust).toBe('external');
    expect(created.created_by).toBe('app');
    const audits = h.db.prepare("SELECT action FROM audit_log WHERE action LIKE '%trust_blocked'").all() as {
      action: string;
    }[];
    expect(audits.length).toBeGreaterThanOrEqual(2);
    expect(h.memory.indexer.isIndexed({ type: 'context_item', id: 'ci-1' })).toBe(true);
  });

  it('runs as the memory.reflect job and keeps the cursor on LLM failure', async () => {
    const h = harness();
    const n1 = addNode(h, { content: 'My favourite tea is genmaicha' });
    h.chat.on(isReflector, () => 'not json at all');
    await expect(h.memory.reflector.reflectThread(0)).rejects.toThrow();
    expect(h.memory.repo.activeProfile()).toHaveLength(0);

    h.chat.clear();
    h.chat.on(isReflector, (c) => {
      expect(c.user).toContain(`[n:${n1}]`); // the failed window is retried
      return { ...empty, profile: [{ key: 'favourite_tea', value: 'genmaicha', source_node_ids: [n1] }] };
    });
    h.jobs.enqueue(JOB_TYPES.memoryReflect, { thread: 0 });
    await h.jobs.drain();
    const job = h.jobs.list({ type: JOB_TYPES.memoryReflect })[0]!;
    expect(job.state).toBe('done');
    expect(h.memory.repo.activeProfileByKey('favourite_tea')!.value).toBe('genmaicha');
  });

  it('includes tool errors and rejected approvals in the window', async () => {
    const h = harness();
    const n1 = addNode(h, { content: 'book the 7am train' });
    addNode(h, {
      role: 'tool',
      kind: 'tool_result',
      content: 'Payment declined: card expired',
      status: 'error',
      data: { name: 'book_train', is_error: true },
    });
    h.db
      .prepare(
        `INSERT INTO approvals(id, thread_id, node_id, tool, args, reason, state, created_at, decided_at)
         VALUES ('ap1', 0, ?, 'email_send', '{"to":"boss@x.com"}', 'too formal', 'rejected', ?, ?)`,
      )
      .run(n1, h.clock.now(), h.clock.now());
    let seen = '';
    h.chat.on(isReflector, (c) => {
      seen = c.user;
      return empty;
    });
    await h.memory.reflector.reflectThread(0);
    expect(seen).toContain('## Tool errors and rejected approvals');
    expect(seen).toContain('book_train (ERROR)');
    expect(seen).toContain('REJECTED email_send');
    expect(seen).toContain('too formal');
  });
});
