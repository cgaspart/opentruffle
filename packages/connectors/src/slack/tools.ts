import type { Citation, ConnectionCtx, Tool } from '@opentruffle/shared';
import { z } from 'zod';
import type { SlackConversation, SlackMessage, SlackUser } from './client.js';
import { rememberSlackThread } from './cycle.js';
import {
  conversationName,
  isoTime,
  messageAuthor,
  messageBody,
  msToTs,
  permalink,
  renderSlackText,
  SKIP_SUBTYPES,
  tsToMs,
  userDisplayName,
} from './format.js';
import { defineSlackTool } from './tool-kit.js';
import { type SlackRuntimeOptions, SlackWorkspace } from './workspace.js';

export const SLACK_APP_ID = 'dev.opentruffle.slack';

/** Slack accepts up to 40k characters; anything above 4k is truncated by some clients. */
const MAX_SEND_CHARS = 40_000;

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

const When = z.union([z.number().int().nonnegative(), z.string().min(1)]);

/** Accept Unix ms, Slack ts strings or ISO dates for `oldest`/`latest`. */
export function toSlackTs(v: number | string | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'number') return msToTs(v);
  if (/^\d+(\.\d+)?$/.test(v)) return v.includes('.') ? v : msToTs(Number(v) > 1e11 ? Number(v) : Number(v) * 1000);
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw new Error(`cannot parse time "${v}"`);
  return msToTs(ms);
}

interface RenderedMessage {
  ts: string;
  thread_ts?: string;
  author: string;
  user_id?: string;
  text: string;
  at: string;
  reply_count?: number;
  permalink: string;
}

async function renderMessages(
  ws: SlackWorkspace,
  channel: SlackConversation,
  messages: SlackMessage[],
  signal: AbortSignal,
): Promise<RenderedMessage[]> {
  const auth = await ws.auth(signal);
  const visible = messages.filter((m) => !m.subtype || !SKIP_SUBTYPES.has(m.subtype));
  await ws.dir.prime(visible, signal);
  return visible
    .map((m) => ({
      ts: m.ts,
      ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}),
      author: messageAuthor(m, ws.dir),
      ...(m.user ? { user_id: m.user } : {}),
      text: messageBody(m, ws.dir),
      at: isoTime(tsToMs(m.ts)),
      ...(m.reply_count ? { reply_count: m.reply_count } : {}),
      permalink: permalink(auth, channel.id, m.ts, m.thread_ts),
    }))
    .sort((a, b) => tsToMs(a.ts) - tsToMs(b.ts));
}

function transcript(name: string, msgs: RenderedMessage[]): string {
  if (!msgs.length) return `No messages in ${name} for that range.`;
  const lines = msgs.map((m) => {
    const thread = m.reply_count ? ` [thread: ${m.reply_count} replies, thread_ts=${m.ts}]` : '';
    return `[${m.at}] ${m.author}: ${m.text}${thread} (ts=${m.ts})`;
  });
  return `${name}:\n${lines.join('\n')}`;
}

function citationsFor(conn: ConnectionCtx, name: string, msgs: RenderedMessage[]): Citation[] {
  return msgs.slice(-20).map((m) => ({
    owner_type: 'web',
    owner_id: m.permalink,
    uri: m.permalink,
    title: `${m.author} in ${name}`,
    quote: m.text.slice(0, 280),
    app_id: conn.appId,
    occurred_at: tsToMs(m.ts),
  }));
}

/** Foreground tools for one Slack connection (one workspace). */
export function slackTools(conn: ConnectionCtx, o: SlackRuntimeOptions = {}): Tool[] {
  let wsPromise: Promise<SlackWorkspace> | undefined;
  const workspace = () => {
    wsPromise ??= SlackWorkspace.open(conn, o).catch((err) => {
      wsPromise = undefined;
      throw err;
    });
    return wsPromise;
  };

  return [
    defineSlackTool(conn, {
      name: 'search_messages',
      description:
        'Search Slack messages in this workspace with Slack search syntax (e.g. "budget in:#finance from:@maya after:2026-11-01"). Returns matching messages with permalinks.',
      schema: z.object({
        query: z.string().min(1).describe('Slack search query; supports in:, from:, before:, after:, has:'),
        limit: z.number().int().min(1).max(50).default(20),
        sort: z.enum(['score', 'timestamp']).default('timestamp'),
      }),
      annotations: { ...READ, title: 'Search Slack' },
      async run(args, ctx) {
        const ws = await workspace();
        const res = await ws.client.call<{
          messages?: {
            total?: number;
            matches?: (SlackMessage & { channel?: { id: string; name?: string }; permalink?: string })[];
          };
        }>(
          'search.messages',
          { query: args.query, count: args.limit, sort: args.sort, sort_dir: 'desc', highlight: false },
          ctx.signal,
        );
        const matches = res.messages?.matches ?? [];
        await ws.dir.prime(matches, ctx.signal);
        const items = matches.map((m) => ({
          ts: m.ts,
          channel_id: m.channel?.id,
          channel: m.channel?.name ? `#${m.channel.name}` : m.channel?.id,
          author: messageAuthor(m, ws.dir),
          text: messageBody(m, ws.dir),
          at: isoTime(tsToMs(m.ts)),
          permalink: m.permalink,
        }));
        if (!items.length)
          return { content: `No Slack messages match "${args.query}".`, data: { total: 0, matches: [] } };
        return {
          content: [
            `${res.messages?.total ?? items.length} Slack matches for "${args.query}" (showing ${items.length}):`,
            ...items.map((m) => `[${m.at}] ${m.channel} — ${m.author}: ${m.text} (${m.permalink ?? m.ts})`),
          ].join('\n'),
          data: { total: res.messages?.total ?? items.length, matches: items },
          citations: items
            .filter((m) => m.permalink)
            .map((m) => ({
              owner_type: 'web',
              owner_id: m.permalink!,
              uri: m.permalink!,
              title: `${m.author} in ${m.channel}`,
              quote: m.text.slice(0, 280),
              app_id: conn.appId,
              occurred_at: tsToMs(m.ts),
            })),
        };
      },
    }),

    defineSlackTool(conn, {
      name: 'list_conversations',
      description:
        'List the channels, private channels, group DMs and DMs the user belongs to in this Slack workspace (ids and names for the other Slack tools).',
      schema: z.object({
        kind: z.enum(['all', 'channels', 'dms']).default('all'),
        query: z.string().optional().describe('Only conversations whose name contains this text'),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      annotations: { ...READ, title: 'List Slack conversations' },
      async run(args, ctx) {
        const ws = await workspace();
        let convs = await ws.conversations(ctx.signal);
        if (args.kind === 'channels') convs = convs.filter((c) => !c.is_im && !c.is_mpim);
        if (args.kind === 'dms') convs = convs.filter((c) => c.is_im || c.is_mpim);
        const ims = convs.filter((c) => c.is_im && c.user);
        // Many DMs: one paginated users.list beats a users.info call per DM.
        if (ims.length > 10) await ws.users(ctx.signal);
        else for (const c of ims) await ws.dir.user(c.user!, ctx.signal);
        let rows = convs.map((c) => ({
          id: c.id,
          name: conversationName(c, ws.dir),
          kind: c.is_im ? 'dm' : c.is_mpim ? 'group_dm' : c.is_private ? 'private_channel' : 'channel',
          ...(c.topic?.value ? { topic: renderSlackText(c.topic.value, ws.dir) } : {}),
          ...(c.num_members ? { members: c.num_members } : {}),
        }));
        if (args.query) {
          const q = args.query.toLowerCase().replace(/^#/, '');
          rows = rows.filter((r) => r.name.toLowerCase().includes(q));
        }
        rows = rows.slice(0, args.limit);
        return {
          content: rows.length
            ? rows.map((r) => `${r.id}  ${r.name}  (${r.kind}${r.topic ? ` — ${r.topic}` : ''})`).join('\n')
            : 'No matching Slack conversations.',
          data: { conversations: rows },
        };
      },
    }),

    defineSlackTool(conn, {
      name: 'read_messages',
      description:
        'Read recent messages from a Slack conversation. `channel` may be an id, "#channel", or a person ("@maya", a name or email) for your DM with them. Optional `oldest`/`latest` bound the range (ISO date, Unix ms or Slack ts).',
      schema: z.object({
        channel: z.string().min(1),
        limit: z.number().int().min(1).max(200).default(30),
        oldest: When.optional(),
        latest: When.optional(),
      }),
      annotations: { ...READ, title: 'Read Slack messages' },
      async run(args, ctx) {
        const ws = await workspace();
        const channel = await ws.resolveConversation(args.channel, { signal: ctx.signal });
        const res = await ws.client.call<{ messages: SlackMessage[]; has_more?: boolean }>(
          'conversations.history',
          {
            channel: channel.id,
            limit: args.limit,
            oldest: toSlackTs(args.oldest),
            latest: toSlackTs(args.latest),
            inclusive: true,
          },
          ctx.signal,
        );
        if (channel.is_im && channel.user) await ws.dir.user(channel.user, ctx.signal);
        const name = conversationName(channel, ws.dir);
        const msgs = await renderMessages(ws, channel, res.messages ?? [], ctx.signal);
        return {
          content: transcript(name, msgs) + (res.has_more ? '\n(more messages are available; pass `latest`)' : ''),
          data: { channel: { id: channel.id, name }, messages: msgs, has_more: Boolean(res.has_more) },
          citations: citationsFor(conn, name, msgs),
        };
      },
    }),

    defineSlackTool(conn, {
      name: 'read_thread',
      description: 'Read a Slack thread: the parent message and its replies. `thread_ts` is the parent message ts.',
      schema: z.object({
        channel: z.string().min(1),
        thread_ts: z.string().regex(/^\d+\.\d+$/, 'a Slack ts like 1700000000.000100'),
        limit: z.number().int().min(1).max(200).default(100),
      }),
      annotations: { ...READ, title: 'Read Slack thread' },
      async run(args, ctx) {
        const ws = await workspace();
        const channel = await ws.resolveConversation(args.channel, { signal: ctx.signal });
        const res = await ws.client.call<{ messages: SlackMessage[] }>(
          'conversations.replies',
          { channel: channel.id, ts: args.thread_ts, limit: args.limit },
          ctx.signal,
        );
        if (channel.is_im && channel.user) await ws.dir.user(channel.user, ctx.signal);
        const name = `thread in ${conversationName(channel, ws.dir)}`;
        const msgs = await renderMessages(ws, channel, res.messages ?? [], ctx.signal);
        return {
          content: transcript(name, msgs),
          data: { channel: { id: channel.id }, thread_ts: args.thread_ts, messages: msgs },
          citations: citationsFor(conn, name, msgs),
        };
      },
    }),

    defineSlackTool(conn, {
      name: 'find_user',
      description: 'Look up Slack users in this workspace by name, @handle, email or id.',
      schema: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(25).default(10) }),
      annotations: { ...READ, title: 'Find Slack user' },
      async run(args, ctx) {
        const ws = await workspace();
        const q = args.query.trim().replace(/^@/, '').toLowerCase();
        let matches: SlackUser[];
        if (q.includes('@')) {
          matches = [await ws.resolveUser(q, ctx.signal)];
        } else {
          matches = (await ws.users(ctx.signal))
            .filter((u) => !u.deleted)
            .filter(
              (u) =>
                u.id.toLowerCase() === q ||
                [u.name, u.profile?.display_name, u.profile?.real_name, u.real_name].some((n) =>
                  n?.toLowerCase().includes(q),
                ),
            )
            .slice(0, args.limit);
        }
        const rows = matches.map((u) => ({
          id: u.id,
          handle: u.name,
          name: userDisplayName(u),
          ...(u.profile?.real_name ? { real_name: u.profile.real_name } : {}),
          ...(u.profile?.email ? { email: u.profile.email } : {}),
          ...(u.profile?.title ? { title: u.profile.title } : {}),
          ...(u.tz ? { tz: u.tz } : {}),
          ...(u.is_bot ? { bot: true } : {}),
        }));
        return {
          content: rows.length
            ? rows
                .map(
                  (r) =>
                    `${r.id}  ${r.name} (@${r.handle})${r.email ? ` <${r.email}>` : ''}${r.title ? ` — ${r.title}` : ''}`,
                )
                .join('\n')
            : `No Slack user matches "${args.query}".`,
          data: { users: rows },
        };
      },
    }),

    defineSlackTool(conn, {
      name: 'send_message',
      description:
        'Send a Slack message as the user. `channel` may be an id, "#channel", or a person (exact "@handle", full name or email) to DM them; partial names are refused with candidates. Pass `thread_ts` to reply in a thread.',
      schema: z.object({
        channel: z.string().min(1),
        text: z.string().min(1).max(MAX_SEND_CHARS),
        thread_ts: z
          .string()
          .regex(/^\d+\.\d+$/)
          .optional(),
        broadcast: z.boolean().optional().describe('Also post a thread reply to the channel'),
      }),
      annotations: { ...WRITE, title: 'Send Slack message' },
      async run(args, ctx) {
        const ws = await workspace();
        const channel = await ws.resolveConversation(args.channel, { signal: ctx.signal, openDm: true, exact: true });
        if (channel.is_im && channel.user) await ws.dir.user(channel.user, ctx.signal);
        const recipient = conversationName(channel, ws.dir);
        ctx.progress(`Sending Slack message to ${recipient}`);
        // chat.postMessage is never retried on 5xx/timeouts (SlackUncertainError instead).
        const res = await ws.client.call<{ ts: string; channel: string }>(
          'chat.postMessage',
          {
            channel: channel.id,
            text: args.text,
            thread_ts: args.thread_ts,
            reply_broadcast: args.thread_ts && args.broadcast ? true : undefined,
            unfurl_links: true,
          },
          ctx.signal,
        );
        const auth = await ws.auth(ctx.signal);
        const channelId = res.channel ?? channel.id;
        // Follow the thread (or the new message's future thread) so replies reach the feed.
        rememberSlackThread(conn, channelId, args.thread_ts ?? res.ts, res.ts);
        const link = permalink(auth, channelId, res.ts, args.thread_ts);
        return {
          content: `Sent to ${recipient}${args.thread_ts ? ' (in thread)' : ''} (ts=${res.ts}): ${link}`,
          data: { channel: channelId, recipient, ts: res.ts, permalink: link },
        };
      },
    }),

    defineSlackTool(conn, {
      name: 'add_reaction',
      description: 'Add an emoji reaction (name without colons, e.g. "thumbsup") to a Slack message.',
      schema: z.object({
        channel: z.string().min(1),
        ts: z.string().regex(/^\d+\.\d+$/),
        emoji: z
          .string()
          .min(1)
          .transform((s) => s.replace(/^:|:$/g, '')),
      }),
      annotations: { ...WRITE, idempotentHint: true, title: 'React in Slack' },
      async run(args, ctx) {
        const ws = await workspace();
        const channel = await ws.resolveConversation(args.channel, { signal: ctx.signal, exact: true });
        try {
          await ws.client.call(
            'reactions.add',
            { channel: channel.id, timestamp: args.ts, name: args.emoji },
            ctx.signal,
          );
        } catch (err) {
          if ((err as { code?: string }).code !== 'already_reacted') throw err;
        }
        return { content: `Reacted :${args.emoji}: to ${args.ts}.`, data: { channel: channel.id, ts: args.ts } };
      },
    }),
  ];
}
