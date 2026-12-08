import { nullLogger } from '@opentruffle/kernel';
import { type ChatEngine, type DreamStatus, SLOTS, THREAD_IDS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { SlotManager, slotForThread } from '../src/slots.js';
import { type Harness, harness, until } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MAIN = THREAD_IDS.main;

function dreamStub() {
  const state = { training: true, wakes: 0, activity: [] as string[] };
  const status = (): DreamStatus =>
    ({
      mode: 'auto',
      mode_reason: null,
      current: state.training ? { status: 'training' } : null,
      phase: null,
      pct: null,
      active_adapter_id: 'adapter-7',
      previous_adapter_id: null,
      pending_lessons: 0,
      next_window_start: null,
      idle_since: null,
      back_by: Date.UTC(2026, 11, 8, 5, 40),
    }) as unknown as DreamStatus;
  return {
    state,
    dream: () => ({
      status,
      wake: async () => {
        state.wakes++;
      },
      noteActivity: (s: string) => {
        state.activity.push(s);
      },
    }),
  };
}

describe('Dream interplay', () => {
  it('holds user messages while Dream trains, says so, wakes Dream and runs afterwards', async () => {
    const d = dreamStub();
    h = await harness({ dream: d.dream, dreamPollMs: 1000 });
    const { runId } = await h.agent.send(MAIN, { text: 'are you awake?' });
    expect(d.state.activity).toEqual(['user_message']);
    await until(() => d.state.wakes === 1, 3000, 'wake');
    const notice = h.agent.nodes.query("SELECT * FROM nodes WHERE thread_id = 0 AND kind = 'action'")[0]!;
    expect(notice.content).toBe('Dreaming — back by 05:40');
    expect(h.agent.runs.get(runId)!.status).toBe('queued');
    const early = h.agent.waitRun(runId, { timeoutMs: 50 });
    h.clock.advance(50);
    await expect(early).rejects.toThrow(/did not finish/);
    d.state.training = false;
    h.clock.advance(950);
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.run.adapter_id).toBe('adapter-7');
    expect(h.agent.nodes.get(notice.id)!.data?.status).toBe('ok');
  });
});

describe('waitRun', () => {
  it('rejects on timeout and on abort while the run keeps going', async () => {
    const d = dreamStub();
    h = await harness({ dream: d.dream, dreamPollMs: 60_000 });
    const { runId } = await h.agent.send(MAIN, { text: 'wait for me' });
    const p = h.agent.waitRun(runId, { timeoutMs: 1000 });
    h.clock.advance(1000);
    await expect(p).rejects.toThrow(/did not finish within 1000 ms/);
    const ac = new AbortController();
    const q = h.agent.waitRun(runId, { signal: ac.signal });
    ac.abort(new Error('caller gone'));
    await expect(q).rejects.toThrow('caller gone');
    await expect(h.agent.waitRun('missing')).rejects.toThrow(/not found/);
    expect(h.agent.runs.get(runId)!.status).toBe('queued');
  });
});

describe('threads and appendNode', () => {
  it('creates card threads, finds them by card id, and seeds runs', async () => {
    h = await harness();
    const t = h.agent.createThread({ kind: 'card', card_id: 'card-9', title: 'Flight' });
    expect(slotForThread(t)).toBe(SLOTS.side);
    expect(h.agent.findThread({ card_id: 'card-9' })?.id).toBe(t.id);
    expect(h.agent.findThread({ card_id: 'nope' })).toBeUndefined();
    const ctxNode = h.agent.appendNode(t.id, {
      role: 'context',
      kind: 'context_item',
      content: 'Flight LH123 departs 10:05',
      data: { purpose: 'card_seed' },
    });
    const runId = await h.agent.startRun(t.id, 'card', [
      { role: 'user', kind: 'message', content: 'when do I leave?' },
    ]);
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.run.slot).toBe(SLOTS.side);
    const msgs = h.mock.requests.at(-1)!.body.messages;
    expect(JSON.stringify(msgs[1])).toContain('purpose=\\"card_seed\\"');
    expect(JSON.stringify(msgs[1])).toContain(`id=\\"n:${ctxNode}\\"`);
    expect(() => h!.agent.createThread({ kind: 'side', parent_node_id: 999999 })).toThrow(/parent node/);
  });

  it('defers context appended during a run until the next run', async () => {
    h = await harness({ tokensPerSecond: 200 });
    const { runId } = await h.agent.send(MAIN, { text: 'first' });
    await until(() => h!.agent.runs.get(runId)!.status === 'running', 3000, 'running');
    const id = h.agent.appendNode(MAIN, { role: 'context', kind: 'context_item', content: 'late news' });
    expect(h.agent.nodes.get(id)!.status).toBe('pending');
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    // no queued run: delivered at the end of the run, after its answer
    const n = h.agent.nodes.get(id)!;
    expect(n.status).toBe('ok');
    const answer = h.agent.nodes.query("SELECT * FROM nodes WHERE run_id = ? AND kind = 'message'", runId)[0]!;
    expect(n.data?.injected_after).toBe(answer.id);
  });
});

describe('slot leases', () => {
  const chat = {
    saves: [] as string[],
    restores: [] as string[],
    async saveSlot(_s: number, name: string) {
      this.saves.push(name);
    },
    async restoreSlot(_s: number, name: string) {
      this.restores.push(name);
      return true;
    },
  };

  it('serialises a slot by priority and preempts background work', async () => {
    const slots = new SlotManager(chat as unknown as ChatEngine, nullLogger);
    let preempted = false;
    const worker = await slots.acquire(3, { priority: 20, preemptible: true, preempt: () => (preempted = true) });
    const order: string[] = [];
    const low = slots.acquire(3, { priority: 50, preemptible: false }).then((l) => {
      order.push('schedule');
      return l;
    });
    const high = slots.acquire(3, { priority: 100, preemptible: false }).then((l) => {
      order.push('user');
      return l;
    });
    expect(preempted).toBe(true);
    worker.release();
    const hl = await high;
    hl.release();
    const ll = await low;
    ll.release();
    expect(order).toEqual(['user', 'schedule']);
    const ac = new AbortController();
    const busy = await slots.acquire(1, { priority: 10, preemptible: false });
    const waiting = slots.acquire(1, { priority: 10, preemptible: false, signal: ac.signal });
    ac.abort();
    await expect(waiting).rejects.toThrow(/aborted/);
    busy.release();
    expect(slots.busy(1)).toBe(false);
  });

  it('saves and restores the shared side slot when its thread changes', async () => {
    const slots = new SlotManager(chat as unknown as ChatEngine, nullLogger);
    await slots.prepareShared(2, 10);
    await slots.prepareShared(2, 11);
    await slots.prepareShared(2, 10);
    await slots.prepareShared(2, 10);
    expect(chat.saves).toEqual(['side-0', 'side-1']);
    expect(chat.restores).toEqual(['side-0']);
    await slots.prepareShared(0, 99);
    expect(chat.saves).toHaveLength(2);
  });

  it('reuses a bounded pool of save names so slot files do not pile up', async () => {
    const saves: string[] = [];
    const restores: string[] = [];
    const c = {
      async saveSlot(_s: number, name: string) {
        saves.push(name);
      },
      async restoreSlot(_s: number, name: string) {
        restores.push(name);
        return true;
      },
    };
    const slots = new SlotManager(c as unknown as ChatEngine, nullLogger, 2);
    for (const t of [1, 2, 3, 4, 5, 6]) await slots.prepareShared(2, t);
    expect(new Set(saves).size).toBe(2);
    expect(restores).toEqual([]);
    // 5 was saved most recently and is restored from its pooled name; 1 was evicted (cold).
    await slots.prepareShared(2, 5);
    expect(restores).toHaveLength(1);
    expect(saves.at(-2)).toBe(restores[0]);
    restores.length = 0;
    await slots.prepareShared(2, 1);
    expect(restores).toEqual([]);
    slots.forget(5);
    await slots.prepareShared(2, 5);
    expect(restores).toEqual([]);
    expect(new Set(saves).size).toBe(2);
  });

  it('reports the owner of a lease', async () => {
    const slots = new SlotManager(chat as unknown as ChatEngine, nullLogger);
    const l = await slots.acquire(3, { priority: 20, preemptible: true, owner: 'run-1' });
    expect(slots.heldBy(3)).toBe('run-1');
    l.release();
    expect(slots.heldBy(3)).toBeUndefined();
  });
});
