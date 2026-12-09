import { AppManifest, InstallStep, ScheduleSpec } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDiscordApp,
  DISCORD_APP_ID,
  type DiscordCycleOptions,
  discordApp,
  discordCycle,
  discordTools,
  parseDiscordCursor,
  renderDiscordText,
  snowflakeAt,
  snowflakeTime,
  splitDiscordMessage,
} from '../../src/discord/index.js';
import { FakeDiscord } from './fake-discord.js';
import { callTool, type FakeConn, fakeConn, type MockHttp, mockHttp, recordingSink, toolCtx } from './helpers.js';

const NOW = Date.parse('2026-12-08T12:00:00Z');
const MAKERS = '1454000780083200001';
const GENERAL = '1479166604083200001';
const ANNOUNCEMENTS = '1479166604083200002';
const MODS = '1479166604083200003';
const THREAD = '1579326583603200001';
const BOOKS_GENERAL = '1479166604083200006';
const DM = '1579578241843200009';
const ANA = { id: '1466583692083200002', username: 'ana.s', global_name: 'Ana' };
const OWNER = { id: '1466583692083200004', username: 'dee', global_name: 'Dee' };

let http: MockHttp;
let dc: FakeDiscord;
let conn: FakeConn;
const opts: DiscordCycleOptions = { now: () => NOW, retries: 0 };

const makeConn = (secrets: Record<string, string> = {}) =>
  fakeConn({ appId: DISCORD_APP_ID, fetch: http.fetch, secrets: { bot_token: 'discord-bot-token', ...secrets } });

beforeEach(() => {
  http = mockHttp();
  dc = new FakeDiscord(http);
  conn = makeConn();
});

afterEach(async () => {
  await http.close();
});

describe('discord app definition', () => {
  it('has a valid manifest, install steps and schedule', () => {
    const m = AppManifest.parse(discordApp.manifest);
    expect(m.bundle_id).toBe('dev.opentruffle.discord');
    expect(m.network?.egress).toEqual(['discord.com']);
    for (const s of discordApp.installSteps ?? []) InstallStep.parse(s);
    ScheduleSpec.parse(discordApp.background!.defaultSchedule);
    const tools = discordTools(conn);
    expect(tools.map((t) => t.name).sort()).toEqual([
      'add_reaction',
      'list_channels',
      'list_servers',
      'read_messages',
      'send_message',
    ]);
    expect(tools.find((t) => t.name === 'send_message')!.annotations.readOnlyHint).toBe(false);
  });

  it('snowflake helpers round-trip time', () => {
    expect(snowflakeTime(snowflakeAt(NOW))).toBe(NOW);
    expect(snowflakeAt(0)).toBe('0');
    expect(snowflakeTime('1579799701094400001')).toBe(Date.parse('2026-12-08T10:00:00Z'));
  });

  it('renders Discord markup', () => {
    const text = renderDiscordText(
      'hi <@1> and <@!2> in <#9> <@&5> <a:wave:77> <t:1796745600:R> <@3>',
      {
        mentions: [
          { id: '1', username: 'a', global_name: 'Ana' },
          { id: '2', username: 'benb' },
        ],
      },
      (id) => (id === '9' ? 'general' : undefined),
    );
    expect(text).toBe('hi @Ana and @benb in #general @role :wave: 2026-12-08T16:00:00.000Z <@3>');
    // HI-6: out-of-range Discord timestamp markup never throws RangeError.
    expect(renderDiscordText('poison <t:99999999999999999> ok', { mentions: [] }, () => undefined)).toBe(
      'poison <t:99999999999999999> ok',
    );
  });

  it('splits long messages under 2000 characters', () => {
    const parts = splitDiscordMessage(`${'a'.repeat(1500)}\n${'b'.repeat(1500)}`);
    expect(parts).toEqual(['a'.repeat(1500), 'b'.repeat(1500)]);
  });
});

describe('discord background cycle', () => {
  it('reads every visible channel within the backfill window', async () => {
    const sink = recordingSink();
    const res = await discordCycle(conn, sink, new AbortController().signal, opts);
    expect(res.error).toBeUndefined();
    expect(res.items).toBe(5);

    const byId = Object.fromEntries(sink.items.map((i) => [i.external_id, i]));
    expect(Object.keys(byId).sort()).toEqual(
      [
        `${GENERAL}:1579799701094400001`,
        `${GENERAL}:1579814800588800001`,
        `${ANNOUNCEMENTS}:1579784601600000001`,
        `${THREAD}:1579822350336000001`,
        `${BOOKS_GENERAL}:1579804734259200001`,
      ].sort(),
    );
    expect(byId[`${GENERAL}:1579799701094400001`]).toMatchObject({
      app_id: DISCORD_APP_ID,
      connection_id: 'conn-1',
      priority: 'high',
      occurred_at: Date.parse('2026-12-08T10:00:00Z'),
      uris: [`https://discord.com/channels/${MAKERS}/${GENERAL}/1579799701094400001`],
      content: '[Discord · Makers · #general] Ana: @Truffle can you summarize #announcements?',
    });
    expect(byId[`${GENERAL}:1579814800588800001`]).toMatchObject({
      priority: 'high',
      content: `[Discord · Makers · #general] benb (replying to truffle: "I'll remind you tomorrow."): thanks! :party:`,
    });
    expect(byId[`${ANNOUNCEMENTS}:1579784601600000001`]).toMatchObject({
      priority: 'normal',
      content:
        '[Discord · Makers · #announcements] Ana: @everyone launch at 2026-12-08T16:00:00.000Z\n[file: plan.pdf]',
    });
    expect(byId[`${THREAD}:1579822350336000001`]).toMatchObject({ priority: 'low' });
    expect(byId[`${BOOKS_GENERAL}:1579804734259200001`]!.content).toBe(
      '[Discord · Book club · #general] Ana: Next book?',
    );

    // The bot's own message, joins and the 30-hour-old message are not ingested.
    expect(sink.items.some((i) => i.content.includes('remind you tomorrow.') && !i.content.includes('replying'))).toBe(
      false,
    );
    expect(sink.items.some((i) => i.content.includes('old news'))).toBe(false);

    const cursor = parseDiscordCursor(res.cursor);
    expect(cursor.bot).toBe('1466583692083200001');
    expect(cursor.channels).toMatchObject({
      [GENERAL]: '1579817317171200001',
      [ANNOUNCEMENTS]: '1579784601600000001',
      // No access: parked at its last message until something new arrives.
      [MODS]: '1579824866918400001',
      [THREAD]: '1579822350336000001',
    });
    expect(conn.cursorValue()).toBe(res.cursor);
  });

  it('reads only channels with new messages on later cycles', async () => {
    const first = await discordCycle(conn, recordingSink(), new AbortController().signal, opts);
    conn.cursor.set(first.cursor!);
    dc.calls = [];
    dc.post(GENERAL, {
      id: '1579831158374400001',
      type: 0,
      content: 'anyone up for a build night?',
      author: ANA,
      timestamp: '2026-12-08T12:05:00.000000+00:00',
      mentions: [],
    });
    const sink = recordingSink();
    const res = await discordCycle(conn, sink, new AbortController().signal, { ...opts, now: () => NOW + 600_000 });
    // Ana mentioned the bot in #general, so her DM channel with it was looked up and read too.
    expect(sink.items.map((i) => i.external_id)).toEqual([
      `${DM}:1579827383500800001`,
      `${GENERAL}:1579831158374400001`,
    ]);
    const reads = dc.callsTo('GET', /\/messages$/);
    expect(reads.map((r) => r.path)).toEqual([`/channels/${DM}/messages`, `/channels/${GENERAL}/messages`]);
    expect(reads[1]!.query.get('after')).toBe('1579817317171200001');
    expect(parseDiscordCursor(res.cursor).channels[GENERAL]).toBe('1579831158374400001');
  });

  it('follows DM channels opened by the send tool', async () => {
    const first = await discordCycle(conn, recordingSink(), new AbortController().signal, opts);
    conn.cursor.set(first.cursor!);
    const sent = await callTool(discordTools(conn, opts), 'send_message', { user: 'ana', text: 'See you at 6?' });
    expect(sent.isError).toBeFalsy();
    const afterSend = parseDiscordCursor(conn.cursorValue());
    expect(afterSend.dms).toContain(DM);
    expect(afterSend.dmUsers[ANA.id]).toBe(DM);

    dc.post(DM, {
      id: '1579831158374400999',
      type: 0,
      content: 'yes!',
      author: ANA,
      timestamp: '2026-12-08T12:06:00.000000+00:00',
      mentions: [],
    });
    const sink = recordingSink();
    const res = await discordCycle(conn, sink, new AbortController().signal, { ...opts, now: () => NOW + 600_000 });
    expect(sink.items).toEqual([
      expect.objectContaining({
        external_id: `${DM}:1579831158374400999`,
        priority: 'high',
        content: '[Discord · DM with Ana] Ana: yes!',
        uris: [`https://discord.com/channels/@me/${DM}/1579831158374400999`],
      }),
    ]);
    expect(parseDiscordCursor(res.cursor).dms).toContain(DM);
  });

  it("reads DMs to the bot from the application's owner without the bot writing first", async () => {
    dc.w.users.push({ id: OWNER.id, username: OWNER.username, global_name: OWNER.global_name });
    dc.application = { id: '1466583692083200001', owner: OWNER };
    const first = await discordCycle(conn, recordingSink(), new AbortController().signal, opts);
    const c1 = parseDiscordCursor(first.cursor);
    const ownerDm = c1.dmUsers[OWNER.id]!;
    expect(ownerDm).toBeDefined();
    expect(c1.dms).toContain(ownerDm);
    // Looking the channel up never posts anything.
    expect(dc.callsTo('POST', `/channels/${ownerDm}/messages`)).toEqual([]);

    conn.cursor.set(first.cursor!);
    dc.post(ownerDm, {
      id: '1579831158374400500',
      type: 0,
      content: 'remind me about the dentist',
      author: OWNER,
      timestamp: '2026-12-08T12:05:00.000000+00:00',
      mentions: [],
    });
    const sink = recordingSink();
    await discordCycle(conn, sink, new AbortController().signal, { ...opts, now: () => NOW + 600_000 });
    expect(sink.items.filter((i) => i.external_id!.startsWith(`${ownerDm}:`))).toEqual([
      expect.objectContaining({
        external_id: `${ownerDm}:1579831158374400500`,
        priority: 'high',
        content: '[Discord · DM with Dee] Dee: remind me about the dentist',
      }),
    ]);
    // The owner lookup is cached for a day.
    expect(dc.callsTo('GET', '/oauth2/applications/@me')).toHaveLength(1);
  });

  it('continues a busy channel where it stopped instead of skipping to its newest message', async () => {
    const first = await discordCycle(conn, recordingSink(), new AbortController().signal, opts);
    conn.cursor.set(first.cursor!);
    const base = 1579831158374400000n;
    for (let i = 1; i <= 250; i++) {
      dc.post(GENERAL, {
        id: String(base + BigInt(i) * 4194304n),
        type: 0,
        content: `msg ${i}`,
        author: ANA,
        timestamp: '2026-12-08T12:05:00.000000+00:00',
        mentions: [],
      });
    }
    const busy = { ...opts, now: () => NOW + 600_000, maxPagesPerChannel: 2 };
    const s1 = recordingSink();
    const r1 = await discordCycle(conn, s1, new AbortController().signal, busy);
    const general1 = s1.items.filter((i) => i.external_id!.startsWith(`${GENERAL}:`));
    expect(general1).toHaveLength(200);
    expect(general1.at(-1)!.content).toContain('msg 200');
    expect(parseDiscordCursor(r1.cursor).channels[GENERAL]).toBe(String(base + 200n * 4194304n));

    conn.cursor.set(r1.cursor!);
    const s2 = recordingSink();
    const r2 = await discordCycle(conn, s2, new AbortController().signal, { ...busy, now: () => NOW + 900_000 });
    const general2 = s2.items.filter((i) => i.external_id!.startsWith(`${GENERAL}:`));
    expect(general2.map((i) => i.content.replace(/^.*: /, ''))).toEqual(
      Array.from({ length: 50 }, (_, k) => `msg ${k + 201}`),
    );
    expect(parseDiscordCursor(r2.cursor).channels[GENERAL]).toBe(String(base + 250n * 4194304n));
  });

  it('skips a channel that keeps failing and still reads the channels after it', async () => {
    const first = await discordCycle(conn, recordingSink(), new AbortController().signal, opts);
    conn.cursor.set(first.cursor!);
    for (const [ch, id] of [
      [GENERAL, '1579831158374400001'],
      [ANNOUNCEMENTS, '1579831158374400002'],
    ] as const) {
      dc.post(ch, {
        id,
        type: 0,
        content: `news in ${ch}`,
        author: ANA,
        timestamp: '2026-12-08T12:05:00.000000+00:00',
        mentions: [],
      });
    }
    dc.fault(`GET /channels/${GENERAL}/messages`, { status: 500, json: { message: 'boom' } });
    const sink = recordingSink();
    const res = await discordCycle(conn, sink, new AbortController().signal, { ...opts, now: () => NOW + 600_000 });
    expect(res.error).toBeUndefined();
    expect(sink.items.map((i) => i.external_id)).toContain(`${ANNOUNCEMENTS}:1579831158374400002`);
    const c = parseDiscordCursor(res.cursor);
    // #general keeps its cursor and is read again next time.
    expect(c.channels[GENERAL]).toBe('1579817317171200001');
    expect(conn.logs.some((l) => l.msg === 'discord: skipping channel')).toBe(true);
  });

  it('keeps DMs the send tool records while a cycle runs', async () => {
    const sink = {
      async submit() {
        // Simulates the send tool recording a DM mid-cycle.
        const s = parseDiscordCursor(conn.cursorValue());
        if (!s.dms.includes(DM)) {
          s.dms.push(DM);
          conn.cursor.set(JSON.stringify(s));
        }
      },
    };
    const res = await discordCycle(conn, sink, new AbortController().signal, opts);
    expect(parseDiscordCursor(res.cursor).dms).toEqual([DM]);
  });

  it('only watches configured channels', async () => {
    conn = makeConn({ channels: `announcements, ${THREAD}` });
    const sink = recordingSink();
    await discordCycle(conn, sink, new AbortController().signal, opts);
    expect(sink.items.map((i) => i.external_id!.split(':')[0]).sort()).toEqual([ANNOUNCEMENTS, THREAD].sort());
  });

  it('reports a rejected token as an auth failure', async () => {
    conn = makeConn({ bot_token: 'nope' });
    const res = await discordCycle(conn, recordingSink(), new AbortController().signal, opts);
    expect(res).toMatchObject({ items: 0, auth_failure: true });
  });

  it('stops polling DMs the bot can no longer open', async () => {
    conn.cursor.set(
      JSON.stringify({
        v: 1,
        bot: '1466583692083200001',
        channels: { '1700000000000000099': '1' },
        dms: ['1700000000000000099'],
        rr: 0,
      }),
    );
    const res = await discordCycle(conn, recordingSink(), new AbortController().signal, opts);
    const c = parseDiscordCursor(res.cursor);
    expect(c.dms).toEqual([]);
    expect(c.channels['1700000000000000099']).toBeUndefined();
  });

  it('runs through the BuiltinApp background entry point', async () => {
    const res = await createDiscordApp(opts).background!.cycle(conn, recordingSink(), new AbortController().signal);
    expect(res.items).toBe(5);
  });
});

describe('discord tools', () => {
  it('list_servers and list_channels', async () => {
    const tools = discordTools(conn, opts);
    const servers = await callTool(tools, 'list_servers', {});
    expect(servers.content).toBe(`${MAKERS}  Makers\n1454000780083200002  Book club`);
    const channels = await callTool(tools, 'list_channels', { server: 'Makers' });
    expect(channels.content).toContain(`${GENERAL}  Makers · #general  (text — Anything goes)`);
    expect(channels.content).toContain(`${ANNOUNCEMENTS}  Makers · #announcements  (announcement)`);
    expect(channels.content).toContain(`${THREAD}  Makers · #launch-thread  (thread)`);
    expect(channels.content).toContain('#Lounge  (voice)');
    expect(channels.content).not.toContain('TEXT CHANNELS');
  });

  it('read_messages resolves server/#channel and rejects ambiguous names', async () => {
    const tools = discordTools(conn, opts);
    const ambiguous = await callTool(tools, 'read_messages', { channel: '#general' });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content).toContain('matches several channels');

    const res = await callTool(tools, 'read_messages', { channel: 'Makers/#general', limit: 3 });
    expect(res.isError).toBeFalsy();
    expect(res.content.split('\n')[0]).toBe('Makers · #general:');
    expect(res.content).toContain('benb ↩1579807250841600001: thanks! :party: (id=1579814800588800001)');
    expect(res.citations?.[0]?.uri).toMatch(/^https:\/\/discord\.com\/channels\/1454000780083200001\//);
    expect(dc.callsTo('GET', `/channels/${GENERAL}/messages`)[0]!.query.get('limit')).toBe('3');
  });

  it('read_messages explains missing access', async () => {
    const res = await callTool(discordTools(conn, opts), 'read_messages', { channel: MODS });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('Missing Access');
  });

  it('send_message posts to channels, splits long text and replies', async () => {
    const ctx = toolCtx();
    const text = `${'x'.repeat(1900)}\n\n${'y'.repeat(500)}`;
    const res = await callTool(
      discordTools(conn, opts),
      'send_message',
      { channel: ANNOUNCEMENTS, text, reply_to: '1579784601600000001' },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    const posts = dc.callsTo('POST', `/channels/${ANNOUNCEMENTS}/messages`);
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toMatchObject({
      content: 'x'.repeat(1900),
      message_reference: { message_id: '1579784601600000001', fail_if_not_exists: false },
      allowed_mentions: { parse: ['users'] },
    });
    expect(posts[1]!.body).not.toHaveProperty('message_reference');
    expect(res.content).toMatch(/^Sent 2 messages to Makers · #announcements: https:\/\/discord\.com\/channels\//);
    expect(ctx.progressed).toEqual(['Sending Discord message to Makers · #announcements']);
  });

  it('send_message never re-posts after a 5xx and says the outcome is unknown', async () => {
    dc.fault(`POST /channels/${ANNOUNCEMENTS}/messages`, { status: 502, json: { message: 'Bad Gateway' } });
    const res = await callTool(discordTools(conn, { ...opts, retries: 2 }), 'send_message', {
      channel: ANNOUNCEMENTS,
      text: 'ship it',
    });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('may or may not have been posted');
    expect(dc.callsTo('POST', `/channels/${ANNOUNCEMENTS}/messages`)).toHaveLength(1);
  });

  it('send_message requires exactly one target', async () => {
    const res = await callTool(discordTools(conn, opts), 'send_message', { text: 'hi' });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('exactly one of `channel` or `user`');
  });

  it('add_reaction encodes the emoji', async () => {
    const res = await callTool(discordTools(conn, opts), 'add_reaction', {
      channel: GENERAL,
      message_id: '1579799701094400001',
      emoji: '👍',
    });
    expect(res.isError).toBeFalsy();
    expect(dc.callsTo('PUT', `/channels/${GENERAL}/messages/1579799701094400001/reactions/👍/@me`)).toHaveLength(1);
  });

  it('reports auth failures to the connection', async () => {
    const bad = makeConn({ bot_token: 'nope' });
    const res = await callTool(discordTools(bad, opts), 'list_servers', {});
    expect(res.isError).toBe(true);
    expect(res.content).toContain('reconnect Discord');
    expect(bad.authFailures).toHaveLength(1);
  });
});
