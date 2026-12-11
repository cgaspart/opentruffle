import { createECDH, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createProcessRunner, freePort } from '@opentruffle/apps';
import { type InstallSession, JOB_TYPES, THREAD_IDS } from '@opentruffle/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Booted, boot, Client, openSse, signedIn, until } from './helpers.js';

/**
 * The full server — every package composed with its real create* — against mock-llm on a random
 * port, driven over HTTP like the PWA does.
 */
describe('integration: full server against mock-llm', { timeout: 60_000 }, () => {
  let b: Booted;
  let c: Client;

  beforeAll(async () => {
    b = await boot({
      scenarios: [
        {
          name: 'it-approval-ask',
          priority: 50,
          match: { last_user_regex: 'remove the zz app', has_tool_result: false },
          steps: [
            { think: 'The user wants the zz app gone. Uninstalling needs their approval.' },
            { text: 'I will remove it.' },
            { tool_call: { name: 'app_uninstall', args: { app_id: 'zz-test' } } },
          ],
        },
        {
          name: 'it-approval-done',
          priority: 50,
          match: { last_tool_name: 'app_uninstall' },
          steps: [{ text: 'The zz app is taken care of.' }],
        },
        {
          name: 'it-card-ask',
          priority: 50,
          match: { last_user_regex: 'tell me about this card' },
          steps: [{ text: 'This card is about your oat flat white order.' }],
        },
      ],
    });
    c = await signedIn(b.url);
  }, 60_000);

  afterAll(async () => {
    await b?.close();
  });

  it('registers a handler for every well-known job type', () => {
    const have = new Set(b.ot.core.registeredJobs());
    for (const t of Object.values(JOB_TYPES)) expect(have.has(t), t).toBe(true);
    expect(have.has('notify.deliver')).toBe(true);
  });

  it('send → stream → tool → approval → answer', async () => {
    const sse = await openSse(`${b.url}/api/events`, c.headers());
    expect(sse.status).toBe(200);
    try {
      const sent = await c.req<{ node_id: number; run_id: string }>(
        'POST',
        `/api/threads/${THREAD_IDS.main}/messages`,
        {
          text: 'please remove the zz app',
        },
      );
      expect(sent.status).toBe(202);
      const runId = sent.body.run_id;

      await until(() => sse.frames.some((f) => f.event === 'approval.created'), 15_000, 'approval.created');
      // The answer streamed as node.delta frames before the tool call.
      expect(sse.frames.some((f) => f.event === 'node.delta' && JSON.parse(f.data).run_id === runId)).toBe(true);
      const created = JSON.parse(sse.frames.find((f) => f.event === 'approval.created')!.data) as {
        approval: { id: string; tool: string };
      };
      expect(created.approval.tool).toContain('app_uninstall');

      const decided = await c.req('POST', `/api/approvals/${created.approval.id}`, { decision: 'approve' });
      expect(decided.status).toBe(200);

      const outcome = await b.ot.core.agent.waitRun(runId, { timeoutMs: 15_000 });
      expect(outcome.run.status).toBe('ok');
      expect(outcome.finalText).toBe('The zz app is taken care of.');
      await until(
        () =>
          sse.frames.some((f) => {
            if (f.event !== 'run.status') return false;
            const p = JSON.parse(f.data) as { run_id: string; status: string };
            return p.run_id === runId && p.status === 'ok';
          }),
        5000,
        'run.status ok over SSE',
      );
      const nodes = await c.req<{ nodes: { kind: string; content: string }[] }>(
        'GET',
        `/api/threads/${THREAD_IDS.main}/nodes?limit=50`,
      );
      expect(nodes.status).toBe(200);
      expect(nodes.body.nodes.some((n) => n.kind === 'tool_result')).toBe(true);
      expect(nodes.body.nodes.some((n) => n.content === 'The zz app is taken care of.')).toBe(true);
    } finally {
      sse.close();
    }
  });

  it('replays missed persisted events with Last-Event-ID', async () => {
    const before = b.ot.core.bus.lastSeq();
    b.ot.core.bus.emit('memory.changed', { entity: 'memory', op: 'create', id: 'mem-1' });
    b.ot.core.bus.emit('memory.changed', { entity: 'memory', op: 'create', id: 'mem-2' });
    const sse = await openSse(`${b.url}/api/events?types=memory.changed`, {
      ...c.headers(),
      'last-event-id': String(before),
    });
    try {
      await until(() => sse.frames.filter((f) => f.event === 'memory.changed').length >= 2, 5000, 'replayed frames');
      const ids = sse.frames.filter((f) => f.event === 'memory.changed').map((f) => Number(f.id));
      expect(ids).toEqual([...ids].sort((x, y) => x - y));
      expect(ids.every((id) => id > before)).toBe(true);
      expect(sse.frames.every((f) => f.event === 'memory.changed')).toBe(true);
    } finally {
      sse.close();
    }
  });

  it('asks about a Home card in its own thread', async () => {
    const card = b.ot.core.proactive.cards.upsert({
      kind: 'text',
      title: 'Your usual coffee order',
      body: 'Oat flat white from Tucán.',
      data: { markdown: '**Oat flat white**' },
      dedupe_key: 'it-coffee',
    });
    const cards = await c.req<{ cards: { id: string }[] }>('GET', '/api/home/cards');
    expect(cards.status).toBe(200);
    expect(cards.body.cards.some((x) => x.id === card.id)).toBe(true);

    const asked = await c.req<{ thread_id: number; run_id: string }>('POST', `/api/home/cards/${card.id}/ask`, {
      text: 'tell me about this card',
    });
    expect(asked.status).toBe(202);
    expect(asked.body.thread_id).not.toBe(THREAD_IDS.main);
    const out = await b.ot.core.agent.waitRun(asked.body.run_id, { timeoutMs: 15_000 });
    expect(out.run.status).toBe('ok');
    expect(out.finalText).toBe('This card is about your oat flat white order.');
    expect(b.ot.core.agent.findThread({ card_id: card.id })?.id).toBe(asked.body.thread_id);
  });

  it('answers a Map query', async () => {
    await b.ot.core.map.rebuildNow({ full: true });
    const r = await c.req<{ highlight_ids: string[]; focus_cluster_id: string | null; answer_run_id: string | null }>(
      'POST',
      '/api/map/query',
      { q: 'coffee order' },
    );
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.highlight_ids)).toBe(true);
    if (r.body.answer_run_id) {
      const out = await b.ot.core.agent.waitRun(r.body.answer_run_id, { timeoutMs: 15_000 });
      expect(['ok', 'error']).toContain(out.run.status);
    }
  });

  it('runs a Dream now with the FakeTrainer', async () => {
    // A few exchanges for the night to learn from.
    for (const text of ['recommend a coffee place', 'and a bakery nearby?', 'which one should I pick?']) {
      const sent = await c.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, { text });
      expect(sent.status).toBe(202);
      await b.ot.core.agent.waitRun(sent.body.run_id, { timeoutMs: 15_000 });
    }
    const run = await c.req('POST', '/api/dreams/run-now');
    expect(run.status).toBe(202);
    await b.ot.core.dream.whenIdle();
    const list = await c.req<{ dreams: { id: string; status: string }[] }>('GET', '/api/dreams');
    expect(list.status).toBe(200);
    expect(list.body.dreams.length).toBeGreaterThan(0);
    const night = list.body.dreams[0]!;
    expect(night.status).not.toBe('running');
    const detail = await c.req<{ dream: { status: string } }>('GET', `/api/dreams/${night.id}`);
    expect(detail.status).toBe(200);
    if (night.status === 'promoted') expect(b.trainer.calls.length).toBeGreaterThan(0);
    // The engines are back after the night.
    expect(b.supervisor.running.has('ot-llm-core')).toBe(true);
  });

  it('subscribes a device to push and delivers to it', async () => {
    const received: { headers: IncomingMessage['headers']; body: Buffer }[] = [];
    const push: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (d: Buffer) => chunks.push(d));
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(201).end();
      });
    });
    await new Promise<void>((r) => push.listen(0, '127.0.0.1', r));
    try {
      const vapid = await c.req<{ public_key: string }>('GET', '/api/push/vapid');
      expect(vapid.status).toBe(200);
      expect(vapid.body.public_key.length).toBeGreaterThan(40);

      const status = await c.req<{ device_id: string }>('GET', '/api/auth/status');
      const deviceId = status.body.device_id;
      const ecdh = createECDH('prime256v1');
      ecdh.generateKeys();
      const endpoint = `http://127.0.0.1:${(push.address() as AddressInfo).port}/push/it-device`;
      const sub = await c.req('POST', `/api/devices/${deviceId}/push`, {
        endpoint,
        expirationTime: null,
        keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
      });
      expect(sub.status).toBe(200);
      const device = await c.req<{ has_push: boolean }>('GET', `/api/devices/${deviceId}`);
      expect(device.body.has_push).toBe(true);

      const out = await b.ot.core.notifier.send({ title: 'Integration', body: 'hello', urgency: 'urgent' });
      expect(out.status).toBe('sent');
      await until(() => received.length > 0, 5000, 'push delivery');
      expect(received[0]!.headers['content-encoding']).toBe('aes128gcm');
      expect(received[0]!.body.length).toBeGreaterThan(16);
    } finally {
      await new Promise<void>((r) => push.close(() => r()));
    }
  });

  it('serves system status and settings', async () => {
    const s = await c.req<{ profile: string; airgap: boolean; jobs: { queued: number }; version: string }>(
      'GET',
      '/api/system/status',
    );
    expect(s.status).toBe(200);
    expect(s.body.profile).toBe('standard');
    expect(s.body.airgap).toBe(false);
    expect(typeof s.body.jobs.queued).toBe('number');

    const put = await c.req<{ assistant_name: string }>('PUT', '/api/settings', { assistant_name: 'Donna' });
    expect(put.status).toBe(200);
    expect(put.body.assistant_name).toBe('Donna');
    // A PUT patches only what it names: the keys it leaves out keep their values, not defaults.
    const named = await c.req('PUT', '/api/settings', { user_name: 'Maya', timezone: 'America/New_York' });
    expect(named.status).toBe(200);
    const done = await c.req<{ user_name: string; assistant_name: string; timezone: string }>('PUT', '/api/settings', {
      onboarding_complete: true,
    });
    expect(done.body).toMatchObject({
      user_name: 'Maya',
      assistant_name: 'Donna',
      timezone: 'America/New_York',
      onboarding_complete: true,
    });
    expect((await c.req('GET', '/api/settings')).body).toMatchObject({ user_name: 'Maya', assistant_name: 'Donna' });
    const bad = await c.req('PUT', '/api/settings', { timezone: 'Mars/Olympus' });
    expect(bad.status).toBe(400);
  });

  it('stores web-search and frontier keys in the vault for their consumers', async () => {
    const put = await c.req('PUT', '/api/secrets/brave_api_key', { value: 'brave-secret' });
    expect(put.status).toBe(200);
    expect(b.vault.records.get('web_search')).toEqual({ brave_api_key: 'brave-secret' });
    expect(await b.ot.core.secrets.get('brave_api_key')).toBe('brave-secret');
    await c.req('PUT', '/api/secrets/frontier.anthropic.api_key', { value: 'sk-ant' });
    expect(await b.ot.core.secrets.get('frontier.anthropic.api_key')).toBe('sk-ant');
    const list = await c.req<{ secrets: { key: string; set: boolean }[] }>('GET', '/api/secrets');
    expect(list.body.secrets.find((s) => s.key === 'brave_api_key')?.set).toBe(true);
    expect(JSON.stringify(list.body)).not.toContain('brave-secret');
    expect((await c.req('PUT', '/api/secrets/browser.amc', { value: 'x' })).status).toBe(404);
    expect((await c.req('DELETE', '/api/secrets/brave_api_key')).status).toBe(200);
    expect(b.vault.records.has('web_search')).toBe(false);
  });

  it('answers unknown API paths with JSON 404 and refuses anonymous calls', async () => {
    const r = await c.req<{ error: { code: string } }>('GET', '/api/does-not-exist');
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('not_found');
    const anon = new Client(b.url);
    const denied = await anon.req<{ error: { code: string } }>('GET', '/api/threads');
    expect(denied.status).toBe(401);
    expect(denied.body.error.code).toBe('unauthorized');
  });
});

const FIXTURE_APP = fileURLToPath(new URL('./fixtures/app-push', import.meta.url));
const SDK_SRC = fileURLToPath(new URL('../../../sdk/python/opentruffle_app/src', import.meta.url));

/**
 * Apps through the ProcessRunner (§7.1): a Python app built on the SDK, installed over HTTP from a
 * local path, reaches core the way every app does without Podman: `POST /api/apps/context` on
 * OT_CORE_URL with its `ot_app_…` token, through the full server (rate limiter, auth middleware,
 * apps router).
 */
describe('integration: a ProcessRunner app pushes context over HTTP', { timeout: 90_000 }, () => {
  let b: Booted;
  let c: Client;
  let connectionId: string;

  beforeAll(async () => {
    // Process apps get OT_CORE_URL from the configured port, so it must be a real one.
    const port = await freePort();
    b = await boot({
      config: { server: { host: '127.0.0.1', port } },
      start: {
        appsProcessRunner: createProcessRunner({
          baseEnv: { PYTHONPATH: SDK_SRC, PYTHONDONTWRITEBYTECODE: '1' },
        }),
      },
    });
    expect(b.url).toBe(`http://127.0.0.1:${port}`);
    c = await signedIn(b.url);
  }, 60_000);

  afterAll(async () => {
    await b?.close();
  });

  it('installs the app from a local path over HTTP', async () => {
    const started = await c.req<InstallSession>('POST', '/api/apps/install', { source: FIXTURE_APP, kind: 'local' });
    expect(started.status).toBe(201);
    let session = started.body;
    await until(
      async () => {
        session = (await c.req<InstallSession>('GET', `/api/apps/install/${started.body.id}`)).body;
        return session.status !== 'running';
      },
      60_000,
      'install to settle',
      // Over HTTP: every 10 ms would exceed the server's own 1200 requests a minute on a slow install.
      250,
    );
    expect(session.error).toBeNull();
    expect(session.status).toBe('done');
    connectionId = session.connection_id!;
    expect(b.ot.core.apps.repo.runtime('dev.opentruffle.test.push')).toMatchObject({ runner: 'process' });
  }, 60_000);

  it('runs a cycle whose submit_text lands as a context item', async () => {
    expect(connectionId).toBeTruthy();
    const items = () =>
      b.ot.core.db
        .prepare(
          'SELECT app_id, content, external_id, priority FROM context_items WHERE connection_id = ? ORDER BY external_id',
        )
        .all(connectionId);
    const checkIn = (n: number) => ({
      app_id: 'dev.opentruffle.test.push',
      content: `Push app check-in #${n}.`,
      external_id: `push-checkin-${n}`,
      priority: 'low',
    });
    // The install kicked off a first cycle (a queued app.cycle job the running queue picks up on
    // its own time): wait for it, so the run below is the second one and never races it.
    const firstCycle = () =>
      b.ot.core.jobs
        .list({ type: JOB_TYPES.appCycle })
        .filter((j) => (j.payload as { connection_id?: string }).connection_id === connectionId);
    await until(
      () => firstCycle().length > 0 && firstCycle().every((j) => j.state !== 'queued' && j.state !== 'running'),
      60_000,
      'the first cycle after install',
    );
    expect(firstCycle().map((j) => j.state)).toEqual(['done']);
    expect(b.ot.core.apps.repo.state(connectionId)).toMatchObject({ last_cycle_status: 'ok', last_error: null });
    expect(items()).toEqual([checkIn(1)]);

    const cycle = await b.ot.core.apps.runCycle(connectionId);
    expect(b.ot.core.apps.repo.state(connectionId)).toMatchObject({ last_cycle_status: 'ok', last_error: null });
    expect(cycle.auth_failure).toBe(false);
    expect(items()).toEqual([checkIn(1), checkIn(2)]);
  }, 60_000);

  it('answers POST /api/apps/context by the app token, not as an API key', async () => {
    const conn = b.ot.core.apps.repo.connection(connectionId)!;
    const token = (b.vault.records.get(conn.vault_ref!) as { app_token: string }).app_token;
    expect(token).toMatch(/^ot_app_/);
    const app = new Client(b.url, { bearer: token, origin: null });
    const ok = await app.req<{ id: string; deduped: boolean }>('POST', '/api/apps/context', {
      content: 'pushed by hand',
      external_id: 'by-hand-1',
    });
    expect(ok.status).toBe(202);
    expect(ok.body.deduped).toBe(false);
    const again = await app.req<{ id: string; deduped: boolean }>('POST', '/api/apps/context', {
      content: 'pushed by hand',
      external_id: 'by-hand-1',
    });
    expect(again.body).toEqual({ id: ok.body.id, deduped: true });

    const wrong = await new Client(b.url, { bearer: 'ot_app_wrong', origin: null }).req<{ error: { message: string } }>(
      'POST',
      '/api/apps/context',
      { content: 'x' },
    );
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.message).toBe('unknown app token');
    // The app token is good for that one route only.
    expect((await app.req('GET', '/api/threads')).status).toBe(401);
  });
});
