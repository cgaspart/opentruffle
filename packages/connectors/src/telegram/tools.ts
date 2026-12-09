import type { ConnectionCtx, Tool } from '@opentruffle/shared';
import { type Api, GrammyError } from 'grammy';
import { z } from 'zod';
import {
  createTelegramApi,
  describeTelegramError,
  TelegramAuthError,
  TelegramConflictError,
  type TelegramRuntimeOptions,
  telegramToken,
  tgCall,
  tgSignal,
} from './client.js';
import { chatInfo, chatLabel, messageLink, splitMessage, type TgMessage, toStoredMessage } from './format.js';
import { type StoreData, type StoredChat, type StoredMessage, TelegramStore, upsertMessage } from './store.js';
import { defineTelegramTool, TelegramToolError } from './tool-kit.js';

export const TELEGRAM_APP_ID = 'dev.opentruffle.telegram';

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

const NO_HISTORY =
  'The Telegram Bot API cannot fetch history: the bot only knows messages it received after it was added to a chat or started by the person.';

/**
 * Resolve a chat reference (id, @username, or a known chat's title / person's name) to a chat id.
 * Read tools accept a unique partial title match; with `exact` (write tools) partial matches are
 * only offered as candidates, so "Ana" never reaches "Banana club".
 */
export function resolveChat(
  ref: string,
  d: StoreData,
  o: { exact?: boolean } = {},
): { chatId: number | string; chat?: StoredChat } {
  const q = ref.trim();
  if (/^-?\d+$/.test(q)) {
    const chat = d.chats[q];
    return { chatId: Number(q), ...(chat ? { chat } : {}) };
  }
  const chats = Object.values(d.chats);
  if (q.startsWith('@')) {
    const handle = q.slice(1).toLowerCase();
    const hit = chats.find((c) => c.username?.toLowerCase() === handle);
    // Public groups and channels can be addressed by @username even when not seen yet.
    return hit ? { chatId: hit.id, chat: hit } : { chatId: q };
  }
  const needle = q.toLowerCase();
  const exact = chats.filter((c) => c.title.toLowerCase() === needle);
  const partial = exact.length ? [] : chats.filter((c) => c.title.toLowerCase().includes(needle));
  if (o.exact && !exact.length && partial.length) {
    throw new TelegramToolError(
      `"${ref}" is not an exact match for any Telegram chat, so nothing was sent. Did you mean: ${partial
        .slice(0, 10)
        .map((c) => `${chatLabel(c)} (id ${c.id})`)
        .join('; ')}? Use the chat id, @username or full name.`,
    );
  }
  const pool = exact.length ? exact : partial;
  if (pool.length === 1) return { chatId: pool[0]!.id, chat: pool[0]! };
  if (pool.length > 1) {
    throw new TelegramToolError(
      `"${ref}" matches several Telegram chats: ${pool
        .slice(0, 10)
        .map((c) => `${chatLabel(c)} (id ${c.id})`)
        .join('; ')}. Use the chat id.`,
    );
  }
  throw new TelegramToolError(
    `No known Telegram chat matches "${ref}". Use list_chats, or ask the person to message the bot first.`,
  );
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function line(m: StoredMessage): string {
  const who = m.outgoing ? 'bot (you)' : (m.from ?? 'unknown');
  const reply = m.reply_to ? ` ↩${m.reply_to}` : '';
  return `[${iso(m.date)}] ${who}${reply}: ${m.text} (id=${m.id}${m.edited ? ', edited' : ''})`;
}

/**
 * Did a send end without an answer from Telegram (a dropped connection, a timeout, a 5xx), so that
 * the message may have been delivered all the same? A 4xx is a definite refusal.
 */
const isUncertainSend = (err: unknown): boolean =>
  !(err instanceof TelegramConflictError) && !(err instanceof GrammyError && err.error_code < 500);

/** Foreground tools for one Telegram bot connection. */
export function telegramTools(conn: ConnectionCtx, o: TelegramRuntimeOptions = {}): Tool[] {
  const store = new TelegramStore(conn.dataDir);
  let apiPromise: Promise<Api> | undefined;
  const api = () => {
    apiPromise ??= telegramToken(conn)
      .then((token) => createTelegramApi(token, conn.fetch, o))
      .catch((err) => {
        apiPromise = undefined;
        throw err;
      });
    return apiPromise;
  };

  return [
    defineTelegramTool(conn, {
      name: 'list_chats',
      description:
        'List the Telegram chats this bot knows (people who messaged it, groups and channels it is in), most recent first.',
      schema: z.object({
        query: z.string().optional().describe('Only chats whose name contains this text'),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      annotations: { ...READ, title: 'List Telegram chats' },
      async run(args) {
        const d = await store.read();
        let chats = Object.values(d.chats).sort((a, b) => b.last_at - a.last_at);
        if (args.query) {
          const q = args.query.toLowerCase().replace(/^@/, '');
          chats = chats.filter((c) => c.title.toLowerCase().includes(q) || c.username?.toLowerCase().includes(q));
        }
        chats = chats.slice(0, args.limit);
        if (!chats.length) {
          return {
            content: `No Telegram chats yet. Message the bot (or add it to a group) and it will appear after the next sync. ${NO_HISTORY}`,
            data: { chats: [] },
          };
        }
        return {
          content: chats.map((c) => `${c.id}  ${chatLabel(c)}  (${c.type}, last message ${iso(c.last_at)})`).join('\n'),
          data: { chats },
        };
      },
    }),

    defineTelegramTool(conn, {
      name: 'read_messages',
      description: `Read recent messages of a Telegram chat from the bot's local log. \`chat\` is a chat id, @username or a known chat/person name. ${NO_HISTORY}`,
      schema: z.object({
        chat: z.string().min(1),
        limit: z.number().int().min(1).max(300).default(30),
        before_id: z.number().int().positive().optional().describe('Only messages older than this message id'),
      }),
      annotations: { ...READ, title: 'Read Telegram messages' },
      async run(args) {
        const d = await store.read();
        const { chatId, chat } = resolveChat(args.chat, d);
        let msgs = d.messages[String(chatId)] ?? [];
        if (args.before_id) msgs = msgs.filter((m) => m.id < args.before_id!);
        msgs = msgs.slice(-args.limit);
        const name = chat ? chatLabel(chat) : String(chatId);
        if (!msgs.length)
          return { content: `No messages from ${name} in the log. ${NO_HISTORY}`, data: { messages: [] } };
        return {
          content: `${name}:\n${msgs.map(line).join('\n')}`,
          data: { chat: chat ?? { id: chatId }, messages: msgs },
          citations: msgs.slice(-20).flatMap((m) => {
            const link = chat ? messageLink(chat, m.id) : undefined;
            return link
              ? [
                  {
                    owner_type: 'web',
                    owner_id: link,
                    uri: link,
                    title: `${m.from ?? 'message'} in ${name}`,
                    quote: m.text.slice(0, 280),
                    app_id: conn.appId,
                    occurred_at: m.date,
                  },
                ]
              : [];
          }),
        };
      },
    }),

    defineTelegramTool(conn, {
      name: 'search_messages',
      description:
        "Search the bot's local Telegram message log for text (case-insensitive), optionally within one chat.",
      schema: z.object({
        query: z.string().min(1),
        chat: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      annotations: { ...READ, title: 'Search Telegram messages' },
      async run(args) {
        const d = await store.read();
        const keys = args.chat ? [String(resolveChat(args.chat, d).chatId)] : Object.keys(d.messages);
        const q = args.query.toLowerCase();
        const hits: { chat: StoredChat | undefined; m: StoredMessage }[] = [];
        for (const k of keys) {
          for (const m of d.messages[k] ?? []) {
            if (m.text.toLowerCase().includes(q) || m.from?.toLowerCase().includes(q))
              hits.push({ chat: d.chats[k], m });
          }
        }
        hits.sort((a, b) => b.m.date - a.m.date);
        const top = hits.slice(0, args.limit);
        if (!top.length) return { content: `No Telegram messages match "${args.query}".`, data: { matches: [] } };
        return {
          content: top.map((h) => `${h.chat ? chatLabel(h.chat) : h.m.chat_id} — ${line(h.m)}`).join('\n'),
          data: { matches: top.map((h) => h.m) },
        };
      },
    }),

    defineTelegramTool(conn, {
      name: 'get_chat',
      description: 'Get details about a Telegram chat (title, type, description, member count) from Telegram.',
      schema: z.object({ chat: z.string().min(1) }),
      annotations: { ...READ, openWorldHint: true, title: 'Telegram chat info' },
      async run(args, ctx) {
        const d = await store.read();
        const { chatId } = resolveChat(args.chat, d);
        const a = await api();
        const info = (await tgCall(() => a.getChat(chatId, tgSignal(ctx.signal)), {
          signal: ctx.signal,
        })) as unknown as {
          id: number;
          type: string;
          title?: string;
          username?: string;
          first_name?: string;
          last_name?: string;
          description?: string;
          bio?: string;
        };
        let members: number | undefined;
        if (info.type !== 'private') {
          members = await tgCall(() => a.getChatMemberCount(chatId, tgSignal(ctx.signal)), {
            signal: ctx.signal,
          }).catch(() => undefined);
        }
        const name = info.title ?? [info.first_name, info.last_name].filter(Boolean).join(' ');
        const about = info.description ?? info.bio;
        return {
          content: [
            `${name} (${info.type}, id ${info.id}${info.username ? `, @${info.username}` : ''})`,
            ...(members !== undefined ? [`${members} members`] : []),
            ...(about ? [about] : []),
          ].join('\n'),
          data: { ...info, ...(members !== undefined ? { member_count: members } : {}) },
        };
      },
    }),

    defineTelegramTool(conn, {
      name: 'send_message',
      description:
        'Send a Telegram message from the bot. `chat` is a chat id, @username or the exact name of a known chat/person (the person must have started a chat with the bot). Long text is split into several messages.',
      schema: z.object({
        chat: z.string().min(1),
        text: z.string().min(1).max(20_000),
        reply_to_message_id: z.number().int().positive().optional(),
        silent: z.boolean().optional().describe('Deliver without a notification sound'),
      }),
      annotations: { ...WRITE, title: 'Send Telegram message' },
      async run(args, ctx) {
        const d = await store.read();
        const { chatId, chat: known } = resolveChat(args.chat, d, { exact: true });
        const a = await api();
        const recipient = known ? chatLabel(known) : String(chatId);
        ctx.progress(`Sending Telegram message to ${recipient}`);
        const parts = splitMessage(args.text);
        const sent: TgMessage[] = [];
        const remember = () =>
          store.update((data) => {
            for (const m of sent) upsertMessage(data, chatInfo(m.chat), toStoredMessage(m, { outgoing: true }));
          });
        try {
          for (const [i, chunk] of parts.entries()) {
            const msg = (await tgCall(
              () =>
                a.sendMessage(
                  chatId,
                  chunk,
                  {
                    ...(i === 0 && args.reply_to_message_id
                      ? {
                          reply_parameters: { message_id: args.reply_to_message_id, allow_sending_without_reply: true },
                        }
                      : {}),
                    ...(args.silent ? { disable_notification: true } : {}),
                  },
                  tgSignal(ctx.signal),
                ),
              { signal: ctx.signal, ...(o.sleep ? { sleep: o.sleep } : {}) },
            )) as unknown as TgMessage;
            sent.push(msg);
          }
        } catch (err) {
          // Say what did go out: a bare error would have the whole text sent again from the start.
          if (sent.length) await remember().catch(() => undefined);
          if (err instanceof TelegramAuthError) throw err;
          const done = sent.length ? ` ${sent.length} of ${parts.length} parts were sent before that.` : '';
          const data = { chat_id: sent[0]?.chat.id ?? chatId, message_ids: sent.map((m) => m.message_id) };
          if (ctx.signal.aborted) {
            if (!sent.length) throw err;
            return { content: `send_message was cancelled.${done}`, isError: true, data };
          }
          if (isUncertainSend(err)) {
            return {
              content: `Telegram did not confirm the message to ${recipient} (${describeTelegramError(err)}); it may or may not have been delivered.${done} The bot cannot read the chat to check, so ask the user before sending it again.`,
              isError: true,
              data: { ...data, uncertain: true },
            };
          }
          if (!sent.length) throw err;
          return {
            content: `Only ${sent.length} of ${parts.length} parts were sent to ${recipient}: ${describeTelegramError(err)}`,
            isError: true,
            data,
          };
        }
        await remember();
        const chat = sent[0] ? chatInfo(sent[0].chat) : undefined;
        return {
          content: `Sent ${sent.length > 1 ? `${sent.length} messages` : 'message'} to ${chat ? chatLabel(chat) : chatId} (id ${sent.map((m) => m.message_id).join(', ')}).`,
          data: { chat_id: sent[0]?.chat.id ?? chatId, message_ids: sent.map((m) => m.message_id) },
        };
      },
    }),

    defineTelegramTool(conn, {
      name: 'add_reaction',
      description: 'React to a Telegram message with an emoji (Telegram allows a fixed set, e.g. 👍 ❤ 🔥 🎉 👀).',
      schema: z.object({
        chat: z.string().min(1),
        message_id: z.number().int().positive(),
        emoji: z.string().min(1).max(16),
      }),
      annotations: { ...WRITE, idempotentHint: true, title: 'React in Telegram' },
      async run(args, ctx) {
        const d = await store.read();
        const { chatId } = resolveChat(args.chat, d, { exact: true });
        const a = await api();
        await tgCall(
          () =>
            a.setMessageReaction(
              chatId,
              args.message_id,
              // biome-ignore lint/suspicious/noExplicitAny: the Bot API validates the emoji
              [{ type: 'emoji', emoji: args.emoji as any }],
              undefined,
              tgSignal(ctx.signal),
            ),
          { signal: ctx.signal },
        );
        return { content: `Reacted ${args.emoji} to message ${args.message_id}.`, data: { chat_id: chatId } };
      },
    }),
  ];
}
