import type { ContextPriority } from '@opentruffle/shared';
import type { StoredChat, StoredMessage, TelegramChatType } from './store.js';

// Structural views of the Bot API objects the connector reads (grammY's own types are deep
// unions; these keep only the fields used here).

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: TelegramChatType;
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TgEntity {
  type: string;
  offset: number;
  length: number;
  user?: TgUser;
}

export interface TgMessage {
  message_id: number;
  date: number;
  edit_date?: number;
  chat: TgChat;
  from?: TgUser;
  sender_chat?: TgChat;
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
  reply_to_message?: TgMessage;
  message_thread_id?: number;
  forward_origin?: {
    type: 'user' | 'hidden_user' | 'chat' | 'channel';
    sender_user?: TgUser;
    sender_user_name?: string;
    sender_chat?: TgChat;
    chat?: TgChat;
  };
  photo?: unknown[];
  document?: { file_name?: string };
  audio?: { title?: string; performer?: string; duration?: number };
  voice?: { duration?: number };
  video?: { duration?: number };
  video_note?: { duration?: number };
  animation?: unknown;
  sticker?: { emoji?: string };
  location?: { latitude: number; longitude: number };
  venue?: { title: string; address: string };
  contact?: { first_name: string; last_name?: string; phone_number: string };
  poll?: { question: string; options?: { text: string }[] };
  new_chat_members?: TgUser[];
  left_chat_member?: TgUser;
  new_chat_title?: string;
  pinned_message?: TgMessage;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  channel_post?: TgMessage;
  edited_channel_post?: TgMessage;
}

export function personName(u: Pick<TgUser, 'first_name' | 'last_name'>): string {
  return [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
}

export function senderName(m: TgMessage): string {
  if (m.from) return personName(m.from) || (m.from.username ? `@${m.from.username}` : String(m.from.id));
  if (m.sender_chat) return m.sender_chat.title ?? 'channel';
  return m.chat.title ?? 'unknown';
}

/** The chat as stored and shown: groups by title, private chats by the person's name. */
export function chatInfo(c: TgChat): Omit<StoredChat, 'last_at'> {
  const title =
    c.type === 'private'
      ? personName({ first_name: c.first_name ?? '', ...(c.last_name ? { last_name: c.last_name } : {}) }) ||
        (c.username ? `@${c.username}` : String(c.id))
      : (c.title ?? String(c.id));
  return { id: c.id, type: c.type, title, ...(c.username ? { username: c.username } : {}) };
}

export function chatLabel(c: Pick<StoredChat, 'type' | 'title' | 'username'>): string {
  if (c.type === 'private') return `DM with ${c.title}${c.username ? ` (@${c.username})` : ''}`;
  return c.type === 'channel' ? `channel ${c.title}` : c.title;
}

function mediaParts(m: TgMessage): string[] {
  const out: string[] = [];
  if (m.photo) out.push('[photo]');
  if (m.document) out.push(`[file: ${m.document.file_name ?? 'document'}]`);
  if (m.audio) out.push(`[audio: ${[m.audio.performer, m.audio.title].filter(Boolean).join(' – ') || 'audio'}]`);
  if (m.voice) out.push(`[voice message${m.voice.duration ? ` ${m.voice.duration}s` : ''}]`);
  if (m.video) out.push('[video]');
  if (m.video_note) out.push('[video message]');
  if (m.animation && !m.document) out.push('[GIF]');
  if (m.sticker) out.push(`[sticker${m.sticker.emoji ? ` ${m.sticker.emoji}` : ''}]`);
  if (m.venue) out.push(`[venue: ${m.venue.title}, ${m.venue.address}]`);
  else if (m.location) out.push(`[location: ${m.location.latitude}, ${m.location.longitude}]`);
  if (m.contact) {
    out.push(`[contact: ${personName(m.contact)} ${m.contact.phone_number}]`);
  }
  if (m.poll) {
    const opts = m.poll.options?.map((o) => o.text).join(' / ');
    out.push(`[poll: ${m.poll.question}${opts ? ` (${opts})` : ''}]`);
  }
  if (m.new_chat_members?.length) out.push(`[joined: ${m.new_chat_members.map(personName).join(', ')}]`);
  if (m.left_chat_member) out.push(`[left: ${personName(m.left_chat_member)}]`);
  if (m.new_chat_title) out.push(`[renamed the chat to "${m.new_chat_title}"]`);
  if (m.pinned_message) out.push(`[pinned: ${truncate(messageText(m.pinned_message), 80)}]`);
  return out;
}

/** Text of a message: body or caption plus media descriptors. */
export function messageText(m: TgMessage): string {
  const body = (m.text ?? m.caption ?? '').trim();
  return [body, ...mediaParts(m)].filter(Boolean).join(' ');
}

function forwardedFrom(m: TgMessage): string | undefined {
  const o = m.forward_origin;
  if (!o) return undefined;
  if (o.sender_user) return personName(o.sender_user);
  if (o.sender_user_name) return o.sender_user_name;
  const c = o.sender_chat ?? o.chat;
  return c?.title ?? (c?.username ? `@${c.username}` : 'someone');
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Does this message @mention the bot or reply to one of its messages? */
export function addressesBot(m: TgMessage, bot: Pick<TgUser, 'id' | 'username'>): boolean {
  if (m.reply_to_message?.from?.id === bot.id) return true;
  const text = m.text ?? m.caption ?? '';
  for (const e of [...(m.entities ?? []), ...(m.caption_entities ?? [])]) {
    if (e.type === 'text_mention' && e.user?.id === bot.id) return true;
    if (e.type === 'mention' && bot.username) {
      const handle = text.slice(e.offset, e.offset + e.length);
      if (handle.toLowerCase() === `@${bot.username.toLowerCase()}`) return true;
    }
    if (e.type === 'bot_command' && bot.username) {
      const cmd = text.slice(e.offset, e.offset + e.length);
      if (cmd.toLowerCase().endsWith(`@${bot.username.toLowerCase()}`)) return true;
    }
  }
  return false;
}

export function telegramPriority(m: TgMessage, bot: Pick<TgUser, 'id' | 'username'>): ContextPriority {
  if (m.chat.type === 'channel') return 'low';
  if (m.chat.type === 'private' || addressesBot(m, bot)) return 'high';
  return 'normal';
}

/** Public link to a message where Telegram has one (public chats and supergroups). */
export function messageLink(chat: Pick<TgChat, 'id' | 'type' | 'username'>, messageId: number): string | undefined {
  if (chat.type === 'private') return undefined;
  if (chat.username) return `https://t.me/${chat.username}/${messageId}`;
  const id = String(chat.id);
  if (id.startsWith('-100')) return `https://t.me/c/${id.slice(4)}/${messageId}`;
  return undefined;
}

export function toStoredMessage(m: TgMessage, o: { outgoing?: boolean } = {}): StoredMessage {
  const fwd = forwardedFrom(m);
  const text = messageText(m);
  return {
    id: m.message_id,
    chat_id: m.chat.id,
    date: m.date * 1000,
    ...(m.from || m.sender_chat ? { from: senderName(m) } : {}),
    ...(m.from ? { from_id: m.from.id } : {}),
    ...(m.from?.username ? { from_username: m.from.username } : {}),
    text: fwd ? `(forwarded from ${fwd}) ${text}` : text,
    ...(m.reply_to_message ? { reply_to: m.reply_to_message.message_id } : {}),
    ...(o.outgoing ? { outgoing: true } : {}),
    ...(m.edit_date ? { edited: m.edit_date * 1000 } : {}),
  };
}

/** The line a context item carries: `[Telegram · DM with Ana] Ana (replying to …): text`. */
export function contextLine(m: TgMessage, edited: boolean): string {
  const chat = chatInfo(m.chat);
  const fwd = forwardedFrom(m);
  const reply = m.reply_to_message
    ? ` (replying to ${senderName(m.reply_to_message)}: "${truncate(messageText(m.reply_to_message).replace(/\s+/g, ' '), 80)}")`
    : '';
  const prefix = `[Telegram · ${chatLabel(chat)}${edited ? ' · edited' : ''}]`;
  return `${prefix} ${senderName(m)}${reply}: ${fwd ? `(forwarded from ${fwd}) ` : ''}${messageText(m)}`;
}

/** Split text into Telegram-sized chunks (4096 chars), preferring paragraph and line breaks. */
export function splitMessage(text: string, max = 4096): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf('\n\n');
    if (cut < max / 2) cut = window.lastIndexOf('\n');
    if (cut < max / 2) cut = window.lastIndexOf(' ');
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}
