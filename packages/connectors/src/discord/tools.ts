import type { Citation, ConnectionCtx, Tool } from '@opentruffle/shared';
import { Routes } from 'discord.js';
import { z } from 'zod';
import { type DChannel, DiscordBot, DiscordRefError, DM_TYPES, type DMessage, THREAD_TYPES, userName } from './bot.js';
import {
  createDiscordRest,
  type DiscordRuntimeOptions,
  dcCall,
  describeDiscordError,
  discordToken,
  isNoAccess,
  isUncertainWrite,
} from './client.js';
import { parseDiscordCursor, rememberDm } from './cycle.js';
import { channelLabel, messageText, messageUrl, splitMessage } from './format.js';
import { type DiscordToolDef, defineDiscordTool } from './tool-kit.js';

export const DISCORD_APP_ID = 'dev.opentruffle.discord';

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

const Snowflake = z.string().regex(/^\d{15,21}$/, 'a Discord id (snowflake)');

const iso = (s: string) => s.replace(/\.\d+(\+00:00|Z)$/, 'Z');

const kindOf = (c: DChannel) =>
  DM_TYPES.has(c.type)
    ? 'dm'
    : THREAD_TYPES.has(c.type)
      ? 'thread'
      : c.type === 5
        ? 'announcement'
        : c.type === 2 || c.type === 13
          ? 'voice'
          : 'text';

/** Foreground tools for one Discord bot connection. */
export function discordTools(conn: ConnectionCtx, o: DiscordRuntimeOptions = {}): Tool[] {
  let botPromise: Promise<DiscordBot> | undefined;
  const getBot = () => {
    botPromise ??= discordToken(conn)
      .then(
        (token) =>
          new DiscordBot(
            createDiscordRest(token, conn.fetch, o),
            createDiscordRest(token, conn.fetch, { ...o, retries: 0 }),
          ),
      )
      .catch((err) => {
        botPromise = undefined;
        throw err;
      });
    return botPromise;
  };

  return [
    defineTool('list_servers', {
      description: 'List the Discord servers (guilds) this bot is a member of.',
      schema: z.object({}),
      annotations: { ...READ, title: 'List Discord servers' },
      async run(_args, ctx) {
        const bot = await getBot();
        const guilds = await bot.guilds(ctx.signal);
        return {
          content: guilds.length
            ? guilds.map((g) => `${g.id}  ${g.name}`).join('\n')
            : 'The bot is not in any server yet. Invite it with the OAuth2 URL from the Discord developer portal.',
          data: { servers: guilds },
        };
      },
    }),

    defineTool('list_channels', {
      description:
        'List the Discord channels and active threads the bot can see (optionally in one server by id or name), plus the DMs it follows (with the app owner, people who addressed it in a server, and people it has messaged; Discord does not let a bot list other DMs).',
      schema: z.object({
        server: z.string().optional(),
        query: z.string().optional().describe('Only channels whose name contains this text'),
      }),
      annotations: { ...READ, title: 'List Discord channels' },
      async run(args, ctx) {
        const bot = await getBot();
        const guilds = await bot.guilds(ctx.signal);
        const scope = args.server
          ? guilds.filter((g) => g.id === args.server || g.name.toLowerCase() === args.server!.toLowerCase())
          : guilds;
        if (args.server && !scope.length)
          throw new DiscordRefError(`The bot is not in a server named "${args.server}".`);
        const rows: { id: string; server?: string; name: string; kind: string; topic?: string }[] = [];
        for (const g of scope) {
          let channels: DChannel[];
          try {
            channels = await bot.channels(g.id, ctx.signal);
          } catch (err) {
            if (isNoAccess(err)) continue;
            throw err;
          }
          for (const c of channels) {
            rows.push({
              id: c.id,
              server: g.name,
              name: `#${c.name ?? c.id}`,
              kind: kindOf(c),
              ...(c.topic ? { topic: c.topic } : {}),
            });
          }
        }
        if (!args.server) {
          for (const dmId of parseDiscordCursor(conn.cursor.get()).dms) {
            try {
              const c = await bot.channel(dmId, ctx.signal);
              rows.push({ id: c.id, name: channelLabel(c), kind: 'dm' });
            } catch (err) {
              if (!isNoAccess(err)) throw err;
            }
          }
        }
        const q = args.query?.toLowerCase().replace(/^#/, '');
        const shown = q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : rows;
        return {
          content: shown.length
            ? shown
                .map(
                  (r) =>
                    `${r.id}  ${r.server ? `${r.server} · ` : ''}${r.name}  (${r.kind}${r.topic ? ` — ${r.topic}` : ''})`,
                )
                .join('\n')
            : 'No matching Discord channels.',
          data: { channels: shown },
        };
      },
    }),

    defineTool('read_messages', {
      description:
        'Read recent messages from a Discord channel, thread or DM. `channel` is an id, "#name", or "server/#name". Use `before`/`after` (message ids) to page.',
      schema: z.object({
        channel: z.string().min(1),
        limit: z.number().int().min(1).max(100).default(50),
        before: Snowflake.optional(),
        after: Snowflake.optional(),
      }),
      annotations: { ...READ, title: 'Read Discord messages' },
      async run(args, ctx) {
        const bot = await getBot();
        const channel = await bot.resolveChannel(args.channel, ctx.signal);
        const q = new URLSearchParams({ limit: String(args.limit) });
        if (args.before) q.set('before', args.before);
        if (args.after) q.set('after', args.after);
        const msgs = (
          await dcCall<DMessage[]>(() =>
            bot.rest.get(Routes.channelMessages(channel.id), { query: q, signal: ctx.signal }),
          )
        ).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
        if (channel.guild_id) await bot.guilds(ctx.signal);
        const name = channelLabel(channel, bot.guildName(channel.guild_id));
        const names = (id: string) => bot.channelName(id);
        const rows = msgs.map((m) => ({
          id: m.id,
          author: userName(m.author),
          author_id: m.author.id,
          ...(m.author.bot ? { bot: true } : {}),
          at: iso(m.timestamp),
          text: messageText(m, names),
          ...(m.referenced_message ? { reply_to: m.referenced_message.id } : {}),
          url: messageUrl(m, channel.guild_id),
        }));
        const citations: Citation[] = rows.slice(-20).map((r) => ({
          owner_type: 'web',
          owner_id: r.url,
          uri: r.url,
          title: `${r.author} in ${name}`,
          quote: r.text.slice(0, 280),
          app_id: conn.appId,
          occurred_at: Date.parse(r.at),
        }));
        return {
          content: rows.length
            ? `${name}:\n${rows.map((r) => `[${r.at}] ${r.author}${r.reply_to ? ` ↩${r.reply_to}` : ''}: ${r.text} (id=${r.id})`).join('\n')}`
            : `No messages in ${name} for that range.`,
          data: { channel: { id: channel.id, name }, messages: rows },
          citations,
        };
      },
    }),

    defineTool('send_message', {
      description:
        'Send a Discord message from the bot to a channel (`channel`: id, "#name" or "server/#name") or as a DM to a user (`user`: id or exact name). Long text is split into several messages.',
      schema: z
        .object({
          channel: z.string().min(1).optional(),
          user: z.string().min(1).optional(),
          text: z.string().min(1).max(20_000),
          reply_to: Snowflake.optional().describe('Message id to reply to'),
        })
        .refine((v) => Boolean(v.channel) !== Boolean(v.user), { message: 'pass exactly one of `channel` or `user`' }),
      annotations: { ...WRITE, title: 'Send Discord message' },
      async run(args, ctx) {
        const bot = await getBot();
        let channel: DChannel;
        let userId: string | undefined;
        if (args.user) {
          const user = await bot.resolveUser(args.user, ctx.signal);
          channel = await bot.openDm(user.id, ctx.signal);
          channel.recipients ??= [user];
          userId = user.id;
        } else {
          channel = await bot.resolveChannel(args.channel!, ctx.signal);
        }
        if (channel.guild_id) await bot.guilds(ctx.signal);
        const recipient = channelLabel(channel, bot.guildName(channel.guild_id));
        ctx.progress(`Sending Discord message to ${recipient}`);
        const parts = splitMessage(args.text);
        const sent: DMessage[] = [];
        try {
          for (const [i, chunk] of parts.entries()) {
            const body: Record<string, unknown> = { content: chunk, allowed_mentions: { parse: ['users'] } };
            if (i === 0 && args.reply_to)
              body.message_reference = { message_id: args.reply_to, fail_if_not_exists: false };
            // Never retried automatically (bot.writer): a repeated POST could post twice.
            sent.push(
              await dcCall<DMessage>(() =>
                bot.writer.post(Routes.channelMessages(channel.id), { body, signal: ctx.signal }),
              ),
            );
          }
        } catch (err) {
          if (sent.length && DM_TYPES.has(channel.type)) rememberDm(conn, channel.id, sent.at(-1)?.id, userId);
          const done = sent.length ? ` ${sent.length} of ${parts.length} parts were sent before that.` : '';
          if (isUncertainWrite(err, ctx.signal)) {
            return {
              content: `Discord did not confirm the message to ${recipient} (${describeDiscordError(err)}); it may or may not have been posted.${done} Check with read_messages before sending again, so nothing is posted twice.`,
              isError: true,
              data: { channel_id: channel.id, recipient, message_ids: sent.map((m) => m.id), uncertain: true },
            };
          }
          if (!sent.length) throw err;
          return {
            content: `${describeDiscordError(err)}${done}`,
            isError: true,
            data: { channel_id: channel.id, recipient, message_ids: sent.map((m) => m.id) },
          };
        }
        if (DM_TYPES.has(channel.type)) rememberDm(conn, channel.id, sent.at(-1)?.id, userId);
        const urls = sent.map((m) => messageUrl(m, channel.guild_id));
        return {
          content: `Sent ${sent.length > 1 ? `${sent.length} messages` : 'message'} to ${recipient}: ${urls.join(' ')}`,
          data: { channel_id: channel.id, recipient, message_ids: sent.map((m) => m.id), urls },
        };
      },
    }),

    defineTool('add_reaction', {
      description: 'React to a Discord message with an emoji (unicode like 👍, or a custom emoji as name:id).',
      schema: z.object({
        channel: z.string().min(1),
        message_id: Snowflake,
        emoji: z.string().min(1).max(64),
      }),
      annotations: { ...WRITE, idempotentHint: true, title: 'React in Discord' },
      async run(args, ctx) {
        const bot = await getBot();
        const channel = await bot.resolveChannel(args.channel, ctx.signal);
        const emoji = args.emoji.replace(/^<a?:(\w+:\d+)>$/, '$1').replace(/^:|:$/g, '');
        await dcCall(() =>
          bot.rest.put(Routes.channelMessageOwnReaction(channel.id, args.message_id, encodeURIComponent(emoji)), {
            signal: ctx.signal,
          }),
        );
        return { content: `Reacted ${args.emoji} to message ${args.message_id}.`, data: { channel_id: channel.id } };
      },
    }),
  ];

  function defineTool<S extends z.ZodType>(name: string, def: Omit<DiscordToolDef<S>, 'name'>): Tool {
    return defineDiscordTool(conn, { name, ...def });
  }
}
