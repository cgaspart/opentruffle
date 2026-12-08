import { AppManifest, InstallStep, ScheduleSpec } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSlackApp,
  parseSlackCursor,
  rememberSlackThread,
  renderSlackText,
  SLACK_APP_ID,
  type SlackCycleOptions,
  SlackUserCache,
  slackApp,
  slackCycle,
  slackTools,
} from '../../src/slack/index.js';
import { FakeSlack } from './fake-slack.js';
import {
  callTool,
  type FakeConn,
  fakeConn,
  instantSleep,
  type MockHttp,
  mockHttp,
  recordingSink,
  toolCtx,
} from './helpers.js';

const NOW = Date.parse('2026-12-08T12:00:00Z');

let http: MockHttp;
let slack: FakeSlack;
let conn: FakeConn;
let waits: number[];
let opts: SlackCycleOptions;

beforeEach(() => {
  http = mockHttp();
  slack = new FakeSlack(http);
  conn = fakeConn({ appId: SLACK_APP_ID, fetch: http.fetch, secrets: { user_token: 'xoxp-test-token' } });
  const s = instantSleep();
  waits = s.waits;
  opts = { now: () => NOW, sleep: s.sleep, userCache: new SlackUserCache() };
});

afterEach(async () => {
  await http.close();
});

describe('slack app definition', () => {
  it('has a valid manifest, install steps and schedule', () => {
    const m = AppManifest.parse(slackApp.manifest);
    expect(m.bundle_id).toBe('dev.opentruffle.slack');
    expect(m.connections).toBe('multi');
    expect(m.permissions_default).toBe('read_only');
    for (const s of slackApp.installSteps ?? []) InstallStep.parse(s);
    expect(slackApp.installSteps?.map((s) => s.type)).toEqual(['secret', 'text', 'welcome']);
    ScheduleSpec.parse(slackApp.background!.defaultSchedule);
  });

  it('exposes read tools as read-only and write tools as writes', () => {
    const tools = slackTools(conn);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual([
      'add_reaction',
      'find_user',
      'list_conversations',
      'read_messages',
      'read_thread',
      'search_messages',
      'send_message',
    ]);
    for (const n of ['search_messages', 'list_conversations', 'read_messages', 'read_thread', 'find_user']) {
      expect(byName[n]!.annotations.readOnlyHint).toBe(true);
    }
    expect(byName.send_message!.annotations.readOnlyHint).toBe(false);
    expect(byName.add_reaction!.annotations.readOnlyHint).toBe(false);
    expect(byName.send_message!.inputSchema).toMatchObject({
      type: 'object',
      required: expect.arrayContaining(['channel', 'text']),
    });
    expect(byName.send_message!.inputSchema).not.toHaveProperty('$schema');
  });
});

describe('renderSlackText', () => {
  const dir = { cached: (id: string) => ({ U0MAYA: 'Maya' })[id] ?? id };
  it('resolves mentions, channels, links and entities', () => {
    expect(
      renderSlackText(
        'hi <@U0MAYA>, see <#C0DESIGN|design> and <https://x.test/a?b=1&amp;c=2|the doc> <!here> &lt;3 <mailto:a@b.test|a@b.test> <!subteam^S1|@eng>',
        dir,
      ),
    ).toBe('hi @Maya, see #design and the doc (https://x.test/a?b=1&c=2) @here <3 a@b.test @eng');
    expect(renderSlackText('<https://plain.test>', dir)).toBe('https://plain.test');
  });
});

describe('slack background cycle', () => {
  it('ingests new DMs, group DMs, channel messages and thread replies with priorities', async () => {
    const sink = recordingSink();
    const res = await slackCycle(conn, sink, new AbortController().signal, opts);
    expect(res.error).toBeUndefined();
    expect(res.auth_failure).toBeFalsy();
    expect(res.items).toBe(sink.items.length);

    const byId = Object.fromEntries(sink.items.map((i) => [i.external_id, i]));
    expect(Object.keys(byId).sort()).toEqual(
      [
        'T0ACME:C0DESIGN:1796710000.000100',
        'T0ACME:C0DESIGN:1796711000.000100',
        'T0ACME:C0DESIGN:1796711500.000200',
        'T0ACME:C0DESIGN:1796712000.000300',
        'T0ACME:C0RANDOM:1796727000.000100',
        'T0ACME:D0MAYA1:1796725000.000100',
        'T0ACME:G0MPIM1:1796726000.000200',
      ].sort(),
    );

    const dm = byId['T0ACME:D0MAYA1:1796725000.000100']!;
    expect(dm).toMatchObject({
      app_id: SLACK_APP_ID,
      connection_id: 'conn-1',
      priority: 'high',
      occurred_at: 1796725000000,
      uris: ['https://acme.slack.com/archives/D0MAYA1/p1796725000000100'],
    });
    expect(dm.content).toBe(
      '[Slack · Acme · DM with Maya] Maya: Can you review the launch deck (https://figma.com/file/abc) before 3pm?',
    );

    expect(byId['T0ACME:G0MPIM1:1796726000.000200']).toMatchObject({ priority: 'normal' });
    expect(byId['T0ACME:G0MPIM1:1796726000.000200']!.content).toContain('group DM (jo, maya, sam)');
    expect(byId['T0ACME:G0MPIM1:1796726000.000200']!.content).toContain('Sam Ortiz: Lunch at noon?');

    // A mention of the user is high priority; their own message is low.
    expect(byId['T0ACME:C0DESIGN:1796710000.000100']).toMatchObject({ priority: 'high' });
    expect(byId['T0ACME:C0DESIGN:1796710000.000100']!.content).toBe(
      '[Slack · Acme · #design] Maya: New mocks are up, @Jo please look & comment',
    );
    expect(byId['T0ACME:C0DESIGN:1796711000.000100']).toMatchObject({ priority: 'low' });

    // Thread replies carry the parent and a thread permalink; the user is in this thread.
    const reply = byId['T0ACME:C0DESIGN:1796711500.000200']!;
    expect(reply.priority).toBe('normal');
    expect(reply.content).toContain('(reply in thread "New mocks are up, @Jo please look & comment" by Maya)');
    expect(reply.uris).toEqual([
      'https://acme.slack.com/archives/C0DESIGN/p1796711500000200?thread_ts=1796710000.000100&cid=C0DESIGN',
    ]);

    // @here from a bot in a channel → normal.
    expect(byId['T0ACME:C0RANDOM:1796727000.000100']).toMatchObject({ priority: 'normal' });
    expect(byId['T0ACME:C0RANDOM:1796727000.000100']!.content).toContain('Standup Bot: Standup in 5 @here');

    // First sight of a conversation reads only the 2-day backfill window.
    const firstHistory = slack.callsTo('conversations.history').find((c) => c.params.channel === 'C0RANDOM')!;
    expect(firstHistory.params.oldest).toBe(((NOW - 2 * 86_400_000) / 1000).toFixed(6));
    expect(sink.items.some((i) => i.content.includes('old message'))).toBe(false);
    expect(sink.items.some((i) => i.content.includes('has joined'))).toBe(false);

    const cursor = parseSlackCursor(res.cursor);
    expect(cursor).toMatchObject({ team: 'T0ACME', user: 'U0ME' });
    expect(cursor.conv).toMatchObject({
      D0MAYA1: '1796725000.000100',
      C0DESIGN: '1796711000.000100',
      C0RANDOM: '1796727000.000100',
    });
    expect(cursor.threads['C0DESIGN:1796710000.000100']).toEqual({
      latest: '1796712000.000300',
      touched: 1796712000000,
      checked: NOW,
      mine: true,
    });
    // Every DM message is followed for replies, as is the user's own channel message.
    expect(cursor.threads['D0MAYA1:1796725000.000100']).toMatchObject({ latest: '1796725000.000100', mine: true });
    expect(cursor.threads['C0DESIGN:1796711000.000100']).toMatchObject({ mine: true });
    // A bot's channel message nobody replied to is not.
    expect(cursor.threads['C0RANDOM:1796727000.000100']).toBeUndefined();
    expect(conn.cursorValue()).toBe(res.cursor);
  });

  it('resumes from the cursor without duplicates and follows threads the user is in', async () => {
    const first = await slackCycle(conn, recordingSink(), new AbortController().signal, opts);
    conn.cursor.set(first.cursor!);
    slack.calls = [];

    // A new DM, and a new reply in the tracked thread whose parent stays older than the cursor.
    slack.post('D0MAYA1', { type: 'message', user: 'U0MAYA', text: 'ping?', ts: '1796729000.000100' });
    slack.reply('C0DESIGN', '1796710000.000100', {
      type: 'message',
      user: 'U0MAYA',
      text: 'v2 attached',
      ts: '1796729500.000100',
    });

    const sink = recordingSink();
    const later = { ...opts, now: () => NOW + 600_000 };
    const res = await slackCycle(conn, sink, new AbortController().signal, later);
    expect(res.error).toBeUndefined();
    expect(sink.items.map((i) => i.external_id).sort()).toEqual([
      'T0ACME:C0DESIGN:1796729500.000100',
      'T0ACME:D0MAYA1:1796729000.000100',
    ]);
    const dmCall = slack.callsTo('conversations.history').find((c) => c.params.channel === 'D0MAYA1')!;
    expect(dmCall.params.oldest).toBe('1796725000.000100');
    const threadReply = sink.items.find((i) => i.external_id === 'T0ACME:C0DESIGN:1796729500.000100')!;
    expect(threadReply.priority).toBe('normal');
    expect(threadReply.content).toContain('reply in thread');
    expect(parseSlackCursor(res.cursor).threads['C0DESIGN:1796710000.000100']!.latest).toBe('1796729500.000100');

    // Nothing new → nothing ingested.
    conn.cursor.set(res.cursor!);
    const again = recordingSink();
    await slackCycle(conn, again, new AbortController().signal, later);
    expect(again.items).toEqual([]);
  });

  it('picks up thread replies posted after the cycle that read the parent', async () => {
    // The user writes in the DM; a cycle reads it; Maya answers in a thread afterwards.
    slack.post('D0MAYA1', { type: 'message', user: 'U0ME', text: 'Deck is ready', ts: '1796728000.000100' });
    const first = await slackCycle(conn, recordingSink(), new AbortController().signal, opts);
    conn.cursor.set(first.cursor!);
    slack.reply('D0MAYA1', '1796728000.000100', {
      type: 'message',
      user: 'U0MAYA',
      text: '<@U0ME> yes, looks great',
      ts: '1796729000.000100',
    });
    const sink = recordingSink();
    const res = await slackCycle(conn, sink, new AbortController().signal, { ...opts, now: () => NOW + 300_000 });
    expect(res.error).toBeUndefined();
    expect(sink.items).toEqual([
      expect.objectContaining({
        external_id: 'T0ACME:D0MAYA1:1796729000.000100',
        priority: 'high',
        content: '[Slack · Acme · DM with Maya] Maya (reply in thread "Deck is ready" by Jo): @Jo yes, looks great',
      }),
    ]);
  });

  it('finds mentions in replies under older threads the user was not in (search)', async () => {
    const first = await slackCycle(conn, recordingSink(), new AbortController().signal, opts);
    conn.cursor.set(first.cursor!);
    // The standup message was read with no replies and is not followed.
    expect(parseSlackCursor(first.cursor).threads['C0RANDOM:1796727000.000100']).toBeUndefined();
    slack.ws.history.C0RANDOM![0]!.reply_count = 0;
    slack.reply('C0RANDOM', '1796727000.000100', {
      type: 'message',
      user: 'U0SAM',
      text: 'one more thing',
      ts: '1796729000.000100',
    });
    slack.reply('C0RANDOM', '1796727000.000100', {
      type: 'message',
      user: 'U0SAM',
      text: '<@U0ME> can you take notes?',
      ts: '1796729100.000100',
    });
    const sink = recordingSink();
    const later = { ...opts, now: () => NOW + 300_000 };
    const res = await slackCycle(conn, sink, new AbortController().signal, later);
    expect(res.error).toBeUndefined();
    expect(slack.callsTo('search.messages').map((c) => c.params.query)).toContain('<@U0ME> after:2026-12-05');
    expect(sink.items).toEqual([
      expect.objectContaining({
        external_id: 'T0ACME:C0RANDOM:1796729100.000100',
        priority: 'high',
        content: expect.stringContaining(
          'Sam Ortiz (reply in thread "Standup in 5 @here" by Standup Bot): @Jo can you',
        ),
      }),
    ]);
    const c2 = parseSlackCursor(res.cursor);
    expect(c2.threads['C0RANDOM:1796727000.000100']).toMatchObject({ latest: '1796729100.000100', mine: true });
    expect(c2.search).toBe('1796729100.000100');

    // Later replies in that thread are followed without another mention.
    conn.cursor.set(res.cursor!);
    slack.reply('C0RANDOM', '1796727000.000100', {
      type: 'message',
      user: 'U0SAM',
      text: 'thanks!',
      ts: '1796729500.000100',
    });
    const again = recordingSink();
    await slackCycle(conn, again, new AbortController().signal, { ...opts, now: () => NOW + 600_000 });
    expect(again.items.map((i) => [i.external_id, i.priority])).toEqual([
      ['T0ACME:C0RANDOM:1796729500.000100', 'normal'],
    ]);
  });

  it('follows threads the user replied in through the send tool', async () => {
    const first = await slackCycle(conn, recordingSink(), new AbortController().signal, opts);
    conn.cursor.set(first.cursor!);
    slack.ws.history.C0RANDOM![0]!.reply_count = 0;
    const sent = await callTool(slackTools(conn, opts), 'send_message', {
      channel: '#random',
      text: 'I can join',
      thread_ts: '1796727000.000100',
    });
    expect(sent.isError).toBeFalsy();
    const sentTs = (sent.data as { ts: string }).ts;
    expect(parseSlackCursor(conn.cursorValue()).threads['C0RANDOM:1796727000.000100']).toMatchObject({
      latest: sentTs,
      mine: true,
    });
    slack.reply('C0RANDOM', '1796727000.000100', {
      type: 'message',
      user: 'U0SAM',
      text: 'great, see you',
      ts: `${Number(sentTs.split('.')[0]) + 5}.000100`,
    });
    const sink = recordingSink();
    await slackCycle(conn, sink, new AbortController().signal, { ...opts, now: () => NOW + 300_000 });
    expect(sink.items.map((i) => [i.content, i.priority])).toEqual([
      [
        expect.stringContaining('Sam Ortiz (reply in thread "Standup in 5 @here" by Standup Bot): great, see you'),
        'normal',
      ],
    ]);
  });

  it('keeps threads the send tool records while a cycle runs', async () => {
    const sink = {
      async submit() {
        rememberSlackThread(conn, 'C0RANDOM', '1796727000.000100', '1796727100.000100');
      },
    };
    const res = await slackCycle(conn, sink, new AbortController().signal, opts);
    expect(parseSlackCursor(res.cursor).threads['C0RANDOM:1796727000.000100']).toMatchObject({ mine: true });
  });

  it('makes progress through a conversation with more threads than the budget allows', async () => {
    slack.ws.conversations.splice(3, 0, { id: 'C0BUSY', name: 'busy', is_member: true } as never);
    slack.ws.history.C0BUSY = [];
    for (let i = 0; i < 15; i++) {
      const ts = `${1796720000 + i * 10}.000100`;
      slack.post('C0BUSY', { type: 'message', user: 'U0SAM', text: `topic ${i}`, ts });
      slack.reply('C0BUSY', ts, {
        type: 'message',
        user: 'U0MAYA',
        text: `answer ${i}`,
        ts: `${1796720005 + i * 10}.000100`,
      });
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let cycle = 0; cycle < 8; cycle++) {
      conn.cursor.set(cursor ?? '');
      const sink = recordingSink();
      const res = await slackCycle(conn, sink, new AbortController().signal, {
        ...opts,
        now: () => NOW + cycle * 300_000,
        maxCallsPerCycle: 14,
      });
      expect(res.error).toBeUndefined();
      seen.push(...sink.items.map((i) => i.external_id!));
      cursor = res.cursor;
    }
    // Nothing was submitted twice, every reply arrived, and the channel after it was reached.
    expect(new Set(seen).size).toBe(seen.length);
    for (let i = 0; i < 15; i++) expect(seen).toContain(`T0ACME:C0BUSY:${1796720005 + i * 10}.000100`);
    expect(seen).toContain('T0ACME:C0RANDOM:1796727000.000100');
    expect(parseSlackCursor(cursor).conv.C0BUSY).toBe('1796720140.000100');
  });

  it('skips a conversation whose threads keep failing and reaches the rest', async () => {
    // Both attempts (maxRetries: 1) of the #design thread fetch fail.
    slack.fault('conversations.replies', { status: 500, json: {} }, { status: 500, json: {} });
    const sink = recordingSink();
    const res = await slackCycle(conn, sink, new AbortController().signal, { ...opts, maxRetries: 1 });
    expect(res.error).toBeUndefined();
    expect(sink.items.some((i) => i.external_id === 'T0ACME:C0RANDOM:1796727000.000100')).toBe(true);
    const c = parseSlackCursor(res.cursor);
    expect(c.conv.C0DESIGN).toBe('1796711000.000100');
    expect(c.rr).toBe(0);
  });

  it('moves past a conversation whose items cannot be stored', async () => {
    const sink = {
      items: [] as string[],
      async submit(item: { external_id?: string }) {
        if (item.external_id?.includes(':C0DESIGN:')) throw new Error('disk full');
        this.items.push(item.external_id!);
      },
    };
    const res = await slackCycle(conn, sink, new AbortController().signal, opts);
    expect(res.error).toBeUndefined();
    expect(sink.items).toContain('T0ACME:C0RANDOM:1796727000.000100');
    const c = parseSlackCursor(res.cursor);
    expect(c.conv.C0DESIGN).toBeUndefined();
    expect(c.conv.C0RANDOM).toBe('1796727000.000100');
  });

  it('only watches configured channels (DMs and mentions always)', async () => {
    conn = fakeConn({
      appId: SLACK_APP_ID,
      fetch: http.fetch,
      secrets: { user_token: 'xoxp-test-token', channels: '#random' },
    });
    const sink = recordingSink();
    await slackCycle(conn, sink, new AbortController().signal, opts);
    const channels = new Set(sink.items.map((i) => i.external_id!.split(':')[1]));
    expect([...channels].sort()).toEqual(['C0DESIGN', 'C0RANDOM', 'D0MAYA1', 'G0MPIM1']);
    // From #design only the mention of the user (found by search) and its thread.
    expect(
      sink.items
        .filter((i) => i.external_id!.includes(':C0DESIGN:'))
        .map((i) => i.external_id)
        .sort(),
    ).toEqual([
      'T0ACME:C0DESIGN:1796710000.000100',
      'T0ACME:C0DESIGN:1796711500.000200',
      'T0ACME:C0DESIGN:1796712000.000300',
    ]);
    expect(sink.items.find((i) => i.external_id === 'T0ACME:C0DESIGN:1796710000.000100')!.priority).toBe('high');
  });

  it('reports invalid tokens as auth failures', async () => {
    slack.fault('auth.test', { json: { ok: false, error: 'token_revoked' } });
    const res = await slackCycle(conn, recordingSink(), new AbortController().signal, opts);
    expect(res).toMatchObject({ items: 0, auth_failure: true });
    expect(res.error).toContain('token_revoked');
  });

  it('reports a missing token as an auth failure', async () => {
    conn = fakeConn({ appId: SLACK_APP_ID, fetch: http.fetch, secrets: {} });
    const res = await slackCycle(conn, recordingSink(), new AbortController().signal, opts);
    expect(res).toMatchObject({ items: 0, auth_failure: true });
  });

  it('waits out 429 rate limits using Retry-After', async () => {
    slack.fault('conversations.history', { status: 429, headers: { 'retry-after': '3' }, json: {} });
    const sink = recordingSink();
    const res = await slackCycle(conn, sink, new AbortController().signal, opts);
    expect(res.error).toBeUndefined();
    expect(waits).toEqual([3000]);
    expect(sink.items.length).toBe(7);
  });

  it('skips conversations it cannot read and keeps going', async () => {
    slack.fault('conversations.history', { json: { ok: false, error: 'channel_not_found' } });
    const sink = recordingSink();
    const res = await slackCycle(conn, sink, new AbortController().signal, opts);
    expect(res.error).toBeUndefined();
    expect(sink.items.some((i) => i.external_id?.includes('D0MAYA1'))).toBe(false);
    expect(sink.items.some((i) => i.external_id?.includes('G0MPIM1'))).toBe(true);
  });

  it('defers conversations past the call budget to the next cycle and rotates channels', async () => {
    const tight = { ...opts, maxCallsPerCycle: 7 };
    const first = await slackCycle(conn, recordingSink(), new AbortController().signal, tight);
    const c1 = parseSlackCursor(first.cursor);
    expect(c1.conv.D0MAYA1).toBeDefined();
    expect(c1.conv.C0RANDOM).toBeUndefined();
    conn.cursor.set(first.cursor!);
    const sink = recordingSink();
    const second = await slackCycle(conn, sink, new AbortController().signal, { ...opts, maxCallsPerCycle: 50 });
    expect(parseSlackCursor(second.cursor).conv.C0RANDOM).toBe('1796727000.000100');
    expect(sink.items.some((i) => i.external_id === 'T0ACME:C0RANDOM:1796727000.000100')).toBe(true);
  });

  it('reads recently active DMs every cycle, ahead of the channel rotation', async () => {
    const first = await slackCycle(conn, recordingSink(), new AbortController().signal, opts);
    const c1 = parseSlackCursor(first.cursor);
    expect(c1.last).toMatchObject({ D0MAYA1: 1796725000000, G0MPIM1: 1796726000000 });
    conn.cursor.set(first.cursor!);
    slack.post('D0MAYA1', { type: 'message', user: 'U0MAYA', text: 'urgent: call me', ts: '1796729000.000100' });
    slack.calls = [];
    const sink = recordingSink();
    // auth.test + users.conversations + two searches + the two hot DMs exhaust the budget (Maya's
    // name is still in the user cache from the first cycle, so no users.info call).
    await slackCycle(conn, sink, new AbortController().signal, { ...opts, maxCallsPerCycle: 6 });
    expect(slack.callsTo('users.info')).toEqual([]);
    expect(sink.items.map((i) => i.external_id)).toEqual(['T0ACME:D0MAYA1:1796729000.000100']);
    expect(slack.callsTo('conversations.history').map((c) => c.params.channel)).toEqual(['D0MAYA1', 'G0MPIM1']);
  });

  it('starts over when the token belongs to another workspace', async () => {
    conn.cursor.set(
      JSON.stringify({
        v: 1,
        team: 'T0OTHER',
        user: 'U0X',
        conv: { D0MAYA1: '1796729999.000000' },
        threads: {},
        rr: 0,
      }),
    );
    const sink = recordingSink();
    await slackCycle(conn, sink, new AbortController().signal, opts);
    expect(sink.items.some((i) => i.external_id === 'T0ACME:D0MAYA1:1796725000.000100')).toBe(true);
  });

  it('returns the cursor progress when aborted', async () => {
    const ac = new AbortController();
    const sink = {
      items: 0,
      async submit() {
        this.items++;
        ac.abort();
      },
    };
    const res = await slackCycle(conn, sink, ac.signal, opts);
    expect(res.error).toBe('cycle aborted');
    expect(res.items).toBe(1);
  });

  it('runs through the BuiltinApp background entry point', async () => {
    const app = createSlackApp(opts);
    const sink = recordingSink();
    const res = await app.background!.cycle(conn, sink, new AbortController().signal);
    expect(res.items).toBe(7);
  });
});

describe('slack tools', () => {
  it('search_messages returns matches with citations', async () => {
    const res = await callTool(slackTools(conn, opts), 'search_messages', { query: 'budget' });
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('#design — Maya: Budget for Q1 is approved');
    expect(res.citations?.[0]).toMatchObject({
      uri: 'https://acme.slack.com/archives/C0DESIGN/p1796600000000100',
      app_id: SLACK_APP_ID,
    });
    expect(slack.callsTo('search.messages')[0]!.params).toMatchObject({ query: 'budget', count: '20' });
  });

  it('list_conversations names DMs and filters', async () => {
    const res = await callTool(slackTools(conn, opts), 'list_conversations', { kind: 'dms' });
    expect(res.content).toContain('D0MAYA1  DM with Maya  (dm)');
    expect(res.content).toContain('G0MPIM1  group DM (jo, maya, sam)  (group_dm)');
    expect(res.content).not.toContain('#design');
    const q = await callTool(slackTools(conn, opts), 'list_conversations', { query: '#des' });
    expect(q.content).toContain('C0DESIGN  #design  (channel — Design crit, Thursdays)');
  });

  it('read_messages resolves #channel and @person references', async () => {
    const tools = slackTools(conn, opts);
    const res = await callTool(tools, 'read_messages', { channel: '#design', limit: 10 });
    expect(res.isError).toBeFalsy();
    expect(res.content).toMatch(/^#design:\n/);
    expect(res.content).toContain('Maya: New mocks are up, @Jo please look & comment [thread: 2 replies');
    expect(res.content).not.toContain('has joined');
    const data = res.data as { messages: { ts: string }[] };
    expect(data.messages.map((m) => m.ts)).toEqual(['1796710000.000100', '1796711000.000100']);

    const dm = await callTool(tools, 'read_messages', { channel: '@maya', oldest: '2026-12-08T00:00:00Z' });
    expect(dm.content).toContain('DM with Maya');
    const call = slack.callsTo('conversations.history').at(-1)!;
    expect(call.params).toMatchObject({
      channel: 'D0MAYA1',
      oldest: (Date.parse('2026-12-08T00:00:00Z') / 1000).toFixed(6),
    });
  });

  it('read_thread returns parent and replies', async () => {
    const res = await callTool(slackTools(conn, opts), 'read_thread', {
      channel: 'C0DESIGN',
      thread_ts: '1796710000.000100',
    });
    expect(res.content).toContain('Sam Ortiz: Love the color update');
    expect(res.content).toContain('Jo: Thanks! will tweak');
  });

  it('find_user searches names and emails', async () => {
    const tools = slackTools(conn, opts);
    const res = await callTool(tools, 'find_user', { query: 'maya' });
    expect(res.content).toContain('U0MAYA  Maya (@maya) <maya@acme.test> — Designer');
    const byEmail = await callTool(tools, 'find_user', { query: 'sam@acme.test' });
    expect(byEmail.content).toContain('U0SAM  Sam Ortiz (@sam)');
  });

  it('send_message posts to a channel, a thread, or opens a DM', async () => {
    const tools = slackTools(conn, opts);
    const ctx = toolCtx();
    const res = await callTool(tools, 'send_message', { channel: '#design', text: 'On it' }, ctx);
    expect(res.isError).toBeFalsy();
    expect(ctx.progressed).toEqual(['Sending Slack message to #design']);
    expect(slack.callsTo('chat.postMessage')[0]!.params).toMatchObject({ channel: 'C0DESIGN', text: 'On it' });
    expect(res.content).toMatch(
      /^Sent to #design \(ts=\d+\.\d+\): https:\/\/acme\.slack\.com\/archives\/C0DESIGN\/p\d+/,
    );

    await callTool(tools, 'send_message', { channel: 'C0DESIGN', text: 'reply', thread_ts: '1796710000.000100' });
    expect(slack.callsTo('chat.postMessage')[1]!.params).toMatchObject({ thread_ts: '1796710000.000100' });

    // Lee has no DM yet: resolved by name and opened.
    const dm = await callTool(tools, 'send_message', { channel: 'Lee Wong', text: 'hello' });
    expect(dm.isError).toBeFalsy();
    expect(slack.callsTo('conversations.open')[0]!.params).toMatchObject({ users: 'U0LEE' });
    expect(dm.content).toContain('DM with Lee');
  });

  it('read tools never open DMs', async () => {
    const res = await callTool(slackTools(conn, opts), 'read_messages', { channel: '@lee' });
    expect(res.isError).toBe(true);
    expect(slack.callsTo('conversations.open')).toEqual([]);
  });

  it('reports ambiguous people', async () => {
    const res = await callTool(slackTools(conn, opts), 'read_messages', { channel: '@a' });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('matches several Slack users');
  });

  it('send_message refuses partial names instead of guessing a recipient', async () => {
    const tools = slackTools(conn, opts);
    // "wong" is a unique partial match for "Lee Wong"; a write needs an exact one.
    const res = await callTool(tools, 'send_message', { channel: 'wong', text: 'hi' });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('"wong" is not an exact match');
    expect(res.content).toContain('Lee (@lee, U0LEE)');
    expect(slack.callsTo('conversations.open')).toEqual([]);
    expect(slack.callsTo('chat.postMessage')).toEqual([]);
    // Read tools still accept a unique partial match.
    const read = await callTool(tools, 'read_messages', { channel: 'chen' });
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('DM with Maya');
  });

  it('send_message never retries a post Slack answered with 5xx', async () => {
    slack.fault('chat.postMessage', { status: 503, json: {} });
    const res = await callTool(slackTools(conn, opts), 'send_message', { channel: '#design', text: 'once' });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('may or may not have gone through');
    expect(slack.callsTo('chat.postMessage')).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('read tools still retry 5xx answers', async () => {
    slack.fault('conversations.history', { status: 502, json: {} });
    const res = await callTool(slackTools(conn, opts), 'read_messages', { channel: '#design' });
    expect(res.isError).toBeFalsy();
    expect(slack.callsTo('conversations.history')).toHaveLength(2);
    expect(waits).toEqual([1000]);
  });

  it('add_reaction tolerates already_reacted', async () => {
    slack.fault('reactions.add', { json: { ok: false, error: 'already_reacted' } });
    const res = await callTool(slackTools(conn, opts), 'add_reaction', {
      channel: 'C0DESIGN',
      ts: '1796710000.000100',
      emoji: ':thumbsup:',
    });
    expect(res.isError).toBeFalsy();
    expect(res.content).toBe('Reacted :thumbsup: to 1796710000.000100.');
  });

  it('validates arguments', async () => {
    const res = await callTool(slackTools(conn, opts), 'send_message', { channel: '#design' });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('Invalid arguments for send_message');
  });

  it('reports auth failures to the connection', async () => {
    slack.fault('users.conversations', { json: { ok: false, error: 'invalid_auth' } });
    const res = await callTool(slackTools(conn, opts), 'list_conversations', {});
    expect(res.isError).toBe(true);
    expect(res.content).toContain('reconnect Slack');
    expect(conn.authFailures).toEqual(['slack users.conversations failed: invalid_auth']);
  });

  it('explains missing scopes', async () => {
    slack.fault('search.messages', { json: { ok: false, error: 'missing_scope', needed: 'search:read' } });
    const res = await callTool(slackTools(conn, opts), 'search_messages', { query: 'x' });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('search:read');
  });
});
