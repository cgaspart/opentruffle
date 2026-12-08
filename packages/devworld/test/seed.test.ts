import type { Card, CardDraft, ContextItemDraft, MemoryCreate, RunStatus } from '@opentruffle/shared';
import { THREAD_IDS } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { type DevworldTarget, generateDevworld, seedDevworld, seedPlan } from '../src/index.ts';

const NOW = Date.UTC(2026, 11, 8, 20, 0);
const world = generateDevworld({ seed: 3, now: NOW, days: 20, eveningDays: 6, dreamNights: [4, 2] });

/** A box that records what the seeder did to it, and when (by the travelled clock). */
function fakeBox(o: { failFirstRuns?: number; status?: RunStatus } = {}) {
  let clock = 0;
  let failures = o.failFirstRuns ?? 0;
  let runs = 0;
  let threads = 10;
  const log: { op: string; at: number; detail?: unknown }[] = [];
  const rec = (op: string, detail?: unknown) => log.push({ op, at: clock, detail });
  const target: DevworldTarget = {
    sink: {
      submit: async (item: ContextItemDraft) => {
        rec('context', item.external_id);
        return { id: `ctx-${log.length}`, deduped: false } as never;
      },
    } as DevworldTarget['sink'],
    cards: {
      upsert: (c: CardDraft) => {
        rec('card', c.dedupe_key);
        return { id: `card-${c.dedupe_key}`, ...c } as unknown as Card;
      },
    },
    agent: {
      createThread: (t) => {
        rec('thread', t.title);
        return { id: ++threads } as never;
      },
      appendNode: (id, n) => {
        rec('node', { id, role: n.role });
        return {} as never;
      },
      send: async (thread, m) => {
        rec('send', { thread, text: m.text });
        return { runId: `run-${++runs}`, nodeId: runs } as never;
      },
      waitRun: async (runId) => {
        const failed = failures > 0;
        if (failed) failures--;
        rec('wait', runId);
        return {
          run: { id: runId, status: failed ? (o.status ?? 'error') : 'ok', error: failed ? 'compacting' : null },
        } as never;
      },
    },
    memory: {
      write: async (m: MemoryCreate) => rec('memory', m.text),
      setProfile: async (k) => rec('profile', k),
      setCustomInstructions: (t) => {
        rec('instructions', t);
      },
    },
    map: { rebuild: async (o) => rec('map', o) as never },
    dream: {
      runNow: async () => rec('dream') as never,
      whenIdle: async () => {
        rec('dream-idle');
      },
    },
    travel: (at) => {
      expect(at).toBeLessThanOrEqual(NOW);
      clock = at;
    },
    settle: async () => {
      rec('settle');
    },
  };
  return { target, log, ops: (op: string) => log.filter((l) => l.op === op) };
}

describe('seedPlan', () => {
  it('orders every step by time, then by kind', () => {
    const plan = seedPlan(world);
    const n = world.context.length + world.memories.length + world.conversations.length;
    expect(plan).toHaveLength(n + world.evenings.length + world.dreams.length);
    for (let i = 1; i < plan.length; i++) expect(plan[i]!.at).toBeGreaterThanOrEqual(plan[i - 1]!.at);
    // Each dream comes after the evening it learns from.
    for (const [i, d] of world.dreams.entries()) {
      const dream = plan.findIndex((s) => s.kind === 'dream' && s.i === i);
      const evening = plan.findIndex((s) => s.kind === 'evening' && world.evenings[s.i]!.date === d.date);
      expect(evening).toBeGreaterThanOrEqual(0);
      expect(dream).toBeGreaterThan(evening);
    }
  });
});

describe('seedDevworld', () => {
  it('writes the world through the ports in time order and reports it', async () => {
    const box = fakeBox();
    const report = await seedDevworld(world, box.target);

    expect(report.context).toBe(world.context.length);
    expect(box.ops('context').map((l) => l.detail)).toEqual(
      [...world.context].sort((a, b) => (a.occurred_at ?? 0) - (b.occurred_at ?? 0)).map((c) => c.external_id),
    );
    expect(report.memories).toBe(world.memories.length);
    expect(report.profile).toBe(world.profile.length);
    expect(box.ops('instructions')).toHaveLength(1);
    expect(report.conversations).toHaveLength(world.conversations.length);
    expect(box.ops('node')).toHaveLength(world.conversations.reduce((n, c) => n + c.messages.length, 0));

    const exchanges = world.evenings.flatMap((e) => e.exchanges);
    expect(box.ops('send').map((l) => l.detail)).toEqual(
      exchanges.map((x) => ({ thread: THREAD_IDS.main, text: x.text })),
    );
    expect(report.runs).toHaveLength(exchanges.length);
    // Each evening's first message is sent at its evening time.
    const sends = box.ops('send');
    let k = 0;
    for (const e of world.evenings) {
      expect(sends[k]!.at).toBe(e.at);
      k += e.exchanges.length;
    }

    expect(report.dreams).toBe(world.dreams.length);
    expect(box.ops('dream').map((l) => l.at)).toEqual(world.dreams.map((d) => d.run_at));
    expect(box.ops('card').map((l) => l.detail)).toEqual(world.cards.map((c) => c.dedupe_key));
    expect(report.cards).toHaveLength(world.cards.length);
    expect(box.ops('map').map((l) => l.detail)).toEqual([{ full: true }]);
    // Cards and the Map land "now", after all history.
    expect(box.ops('card')[0]!.at).toBe(NOW);
    expect(box.log.at(-1)!.op).toBe('settle');
  });

  it('retries a run refused while Main is busy, after letting background work finish', async () => {
    const box = fakeBox({ failFirstRuns: 2 });
    const report = await seedDevworld(world, box.target, { dreams: false, map: false });
    expect(report.runs).toHaveLength(world.evenings.flatMap((e) => e.exchanges).length);
    expect(box.ops('wait')).toHaveLength(report.runs.length + 2);
    expect(box.ops('dream')).toHaveLength(0);
    expect(box.ops('map')).toHaveLength(0);
  });

  it('gives up with the run’s error after three attempts', async () => {
    const box = fakeBox({ failFirstRuns: 3, status: 'timeout' });
    await expect(seedDevworld(world, box.target)).rejects.toThrow(/ended timeout: compacting/);
  });
});
