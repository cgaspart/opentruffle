import type { Thread } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT } from '../src/exit.js';
import { type FakeCore, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

// Thread management from the CLI (§1.2 C4, `truffile convo` /rename /hide /restore /main).

let core: FakeCore | undefined;
let t: TestEnv | undefined;
afterEach(async () => {
  await core?.close();
  t?.cleanup();
  core = undefined;
  t = undefined;
});

const thread = (p: Partial<Thread> & Pick<Thread, 'id'>): Thread => ({
  kind: p.id === 0 ? 'main' : 'side',
  title: null,
  parent_thread_id: null,
  parent_node_id: null,
  card_id: null,
  hidden: false,
  last_read_node_id: null,
  latest_node_id: null,
  unread_count: 0,
  slot_hint: null,
  created_at: 1,
  updated_at: 1,
  ...p,
});

async function setup() {
  const threads = new Map<number, Thread>([
    [0, thread({ id: 0 })],
    [12, thread({ id: 12, title: 'Groceries' })],
    [14, thread({ id: 14, title: 'Old trip', hidden: true })],
  ]);
  core = await startFakeCore({
    handlers: {
      'GET /threads': (r) => ({
        json: {
          threads: [...threads.values()].filter((x) => r.query.get('include_hidden') === 'true' || !x.hidden),
        },
      }),
      'PATCH /threads/:id': (r) => {
        const cur = threads.get(Number(r.params.id));
        if (!cur) return { status: 404, json: { error: { code: 'not_found', message: 'no thread' } } };
        const next = { ...cur, title: (r.body as { title: string }).title };
        threads.set(next.id, next);
        return { json: { thread: next } };
      },
      'POST /threads/:id/hide': (r) => {
        const next = { ...threads.get(Number(r.params.id))!, hidden: true };
        threads.set(next.id, next);
        return { json: { thread: next } };
      },
      'POST /threads/:id/restore': (r) => {
        const next = { ...threads.get(Number(r.params.id))!, hidden: false };
        threads.set(next.id, next);
        return { json: { thread: next } };
      },
      'POST /threads/:id/interrupt': () => ({ json: { ok: true } }),
    },
  });
  t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
  return { core, t, threads };
}

/** Drive the REPL with scripted lines; returns the prompts it showed. */
function script(env: TestEnv, lines: string[]): string[] {
  const prompts: string[] = [];
  env.deps.io = {
    ...env.io,
    stdinIsTTY: true,
    prompt: async (q) => {
      prompts.push(q);
      return lines.shift() ?? null;
    },
  };
  return prompts;
}

describe('ot convo REPL thread commands', () => {
  it('/rename, /hide, /threads all, /restore, /main and /interrupt', async () => {
    const { core, t, threads } = await setup();
    const prompts = script(t, [
      '/rename Weekly groceries',
      '/interrupt',
      '/hide',
      '/threads all',
      '/restore 14',
      '/main',
      '/hide main',
      '/restore',
      '/exit',
    ]);
    const r = await ot(t, 'convo', '--thread', '12');
    expect(r.code).toBe(EXIT.ok);

    expect(core.callsTo('PATCH /threads/:id')).toEqual([
      expect.objectContaining({ params: { id: '12' }, body: { title: 'Weekly groceries' } }),
    ]);
    expect(threads.get(12)).toMatchObject({ title: 'Weekly groceries', hidden: true });
    expect(core.callsTo('POST /threads/:id/interrupt')[0]!.params).toEqual({ id: '12' });
    expect(core.callsTo('POST /threads/:id/hide').map((c) => c.params.id)).toEqual(['12']);
    expect(core.callsTo('POST /threads/:id/restore').map((c) => c.params.id)).toEqual(['14']);
    expect(core.callsTo('GET /threads')[0]!.query.get('include_hidden')).toBe('true');
    expect(threads.get(14)!.hidden).toBe(false);

    // Hiding the current thread goes back to Main; restoring switches to the restored one.
    expect(prompts).toEqual([
      '#12 › ',
      '#12 › ',
      '#12 › ',
      'main › ',
      'main › ',
      '#14 › ',
      'main › ',
      'main › ',
      'main › ',
    ]);
    expect(r.err).toMatch(/renamed #12 to "Weekly groceries"/);
    expect(r.err).toMatch(/hid #12 \(\/restore 12 brings it back\)/);
    expect(r.err).toMatch(/restored #14 and switched to it/);
    expect(r.err).toMatch(/the main thread cannot be hidden or restored/);
    expect(r.err).toMatch(/\/restore needs a thread id/);
    // `/threads all` lists the hidden thread.
    expect(r.out).toMatch(/Old trip/);
  });

  it('/help lists the thread commands', async () => {
    const { t } = await setup();
    script(t, ['/help']);
    const r = await ot(t, 'convo');
    for (const c of ['/main', '/rename <title>', '/hide [id]', '/restore <id>', '/interrupt']) {
      expect(r.err).toContain(c);
    }
  });
});

describe('ot convo rename / hide / restore', () => {
  it('renames a thread and prints JSON', async () => {
    const { core, t } = await setup();
    const r = await ot(t, 'convo', 'rename', '12', 'Trip', 'to', 'Lisbon', '--json');
    expect(r.code).toBe(EXIT.ok);
    expect(r.json()).toMatchObject({ ok: true, thread: { id: 12, title: 'Trip to Lisbon' } });
    expect(core.callsTo('PATCH /threads/:id')[0]!.body).toEqual({ title: 'Trip to Lisbon' });
  });

  it('hides and restores side chats, and refuses Main', async () => {
    const { core, t } = await setup();
    let r = await ot(t, 'convo', 'hide', '12');
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toBe('#12 hidden\n');
    r = await ot(t, 'convo', 'restore', '12', '--json');
    expect(r.json()).toMatchObject({ ok: true, thread: { id: 12, hidden: false } });
    r = await ot(t, 'convo', 'hide', 'main');
    expect(r.code).toBe(EXIT.usage);
    expect(core.callsTo('POST /threads/:id/hide')).toHaveLength(1);
  });

  it('needs a thread and a title', async () => {
    const { t } = await setup();
    expect((await ot(t, 'convo', 'rename')).code).toBe(EXIT.usage);
    expect((await ot(t, 'convo', 'rename', '12')).code).toBe(EXIT.usage);
    expect((await ot(t, 'convo', 'rename', '12', 'x'.repeat(201))).code).toBe(EXIT.usage);
    expect((await ot(t, 'convo', 'hide')).code).toBe(EXIT.usage);
    expect((await ot(t, 'convo', 'restore', 'nope')).code).toBe(EXIT.usage);
  });

  it('reports an unknown thread from core', async () => {
    const { t } = await setup();
    const r = await ot(t, 'convo', 'rename', '99', 'x', '--json');
    expect(r.code).toBe(EXIT.error);
    expect(r.json()).toMatchObject({ ok: false, error: { code: 'not_found', status: 404 } });
  });
});
