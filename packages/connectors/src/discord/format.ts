import type { ContextPriority } from '@opentruffle/shared';
import { type DChannel, DM_TYPES, type DMessage, type DUser, userName } from './bot.js';

/** Message types with conversational content (default and reply). */
export const CONTENT_MESSAGE_TYPES: ReadonlySet<number> = new Set([0, 19]);

/** Replace Discord markup (mentions, channels, custom emoji, timestamps) with readable text. */
export function renderDiscordText(
  content: string,
  m: Pick<DMessage, 'mentions'>,
  channelName: (id: string) => string | undefined,
): string {
  const users = new Map((m.mentions ?? []).map((u) => [u.id, u]));
  return content
    .replace(/<@!?(\d+)>/g, (whole, id: string) => {
      const u = users.get(id);
      return u ? `@${userName(u)}` : whole;
    })
    .replace(/<#(\d+)>/g, (_w, id: string) => `#${channelName(id) ?? id}`)
    .replace(/<@&(\d+)>/g, '@role')
    .replace(/<a?:(\w+):\d+>/g, ':$1:')
    .replace(/<t:(\d+)(?::[tTdDfFR])?>/g, (whole, s: string) => {
      const d = new Date(Number(s) * 1000);
      return Number.isNaN(d.getTime()) ? whole : d.toISOString();
    });
}

/** Body plus attachments, embeds and stickers. */
export function messageText(m: DMessage, channelName: (id: string) => string | undefined): string {
  const parts: string[] = [];
  const body = renderDiscordText(m.content ?? '', m, channelName).trim();
  if (body) parts.push(body);
  for (const a of m.attachments ?? []) parts.push(`[file: ${a.filename}]`);
  for (const e of m.embeds ?? []) {
    const t = [e.title, e.description].filter(Boolean).join(': ').trim();
    if (t && !body.includes(t)) parts.push(`[embed] ${t}${e.url ? ` (${e.url})` : ''}`);
  }
  for (const s of m.sticker_items ?? []) parts.push(`[sticker: ${s.name}]`);
  return parts.join('\n');
}

export function channelLabel(c: DChannel, guildName?: string): string {
  if (DM_TYPES.has(c.type)) {
    const who = (c.recipients ?? []).map(userName).join(', ');
    return c.type === 1 ? `DM with ${who || 'someone'}` : `group DM (${who})`;
  }
  return `${guildName ? `${guildName} · ` : ''}#${c.name ?? c.id}`;
}

export function messageUrl(m: Pick<DMessage, 'id' | 'channel_id' | 'guild_id'>, guildId?: string): string {
  return `https://discord.com/channels/${m.guild_id ?? guildId ?? '@me'}/${m.channel_id}/${m.id}`;
}

export function discordPriority(c: DChannel, m: DMessage, bot: Pick<DUser, 'id'>): ContextPriority {
  if (DM_TYPES.has(c.type)) return 'high';
  if (m.mentions?.some((u) => u.id === bot.id)) return 'high';
  if (m.referenced_message?.author?.id === bot.id) return 'high';
  if (m.mention_everyone) return 'normal';
  return 'low';
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Split text into Discord-sized chunks (2000 chars), preferring paragraph and line breaks. */
export function splitMessage(text: string, max = 2000): string[] {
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
