import type { AppManifest, BuiltinApp, InstallStep } from '@opentruffle/shared';
import { type DiscordCycleOptions, discordCycle } from './cycle.js';
import { DISCORD_APP_ID, discordTools } from './tools.js';

export { DiscordBot, DiscordRefError } from './bot.js';
export { createDiscordRest, DiscordAuthError, isUncertainWrite, snowflakeAt, snowflakeTime } from './client.js';
export {
  type DiscordCursorState,
  type DiscordCycleOptions,
  discordCycle,
  parseDiscordCursor,
  rememberDm,
} from './cycle.js';
export { discordPriority, renderDiscordText, splitMessage as splitDiscordMessage } from './format.js';
export { DISCORD_APP_ID, discordTools } from './tools.js';

/**
 * Bot permissions the invite link asks for: View Channels, Send Messages, Send Messages in
 * Threads, Add Reactions, Read Message History.
 */
export const DISCORD_BOT_PERMISSIONS = (1024n + 2048n + 274877906944n + 64n + 65536n).toString();

export const DISCORD_INSTALL_STEPS: InstallStep[] = [
  {
    type: 'secret',
    id: 'bot_token',
    label: 'Discord bot token',
    help: [
      'At https://discord.com/developers/applications create an application, open "Bot", reset and copy the token, and turn on the "Message Content Intent".',
      `Invite the bot to your server from "OAuth2" → URL Generator with the "bot" scope and permissions ${DISCORD_BOT_PERMISSIONS}`,
      '(View Channels, Send Messages, Send Messages in Threads, Add Reactions, Read Message History).',
      "Direct messages: the bot polls Discord rather than staying connected, and Discord offers no way to list a bot's DMs, so it reads DMs from you (the application owner), from people who mention or reply to it in a server, and from anyone it has messaged first. Other people's DMs to it are not seen.",
    ].join(' '),
  },
  {
    type: 'text',
    id: 'channels',
    label: 'Channels to watch (optional)',
    placeholder: 'general, 123456789012345678',
    help: 'Comma-separated channel names or ids to bring into the background feed. Leave empty to watch every channel the bot can read.',
    optional: true,
  },
  {
    type: 'welcome',
    markdown:
      "Discord is connected. I'll follow the channels your bot can read, plus DMs to it from you, from people who mention or reply to it, and from anyone it has messaged, and can post or DM through it with your permission.",
  },
];

export const DISCORD_MANIFEST: AppManifest = {
  manifest_version: 1,
  bundle_id: DISCORD_APP_ID,
  name: 'Discord',
  version: '1.0.0',
  description: 'A Discord bot of your own: follows the channels it can read and posts or DMs for you.',
  phosphor_icon: 'DiscordLogo',
  connections: 'multi',
  install_steps: DISCORD_INSTALL_STEPS,
  permissions_default: 'read_only',
  network: { egress: ['discord.com'] },
  categories: ['messaging', 'community'],
  homepage: 'https://discord.com/developers/applications',
  requires_internet: true,
};

export function createDiscordApp(o: DiscordCycleOptions = {}): BuiltinApp {
  return {
    manifest: DISCORD_MANIFEST,
    installSteps: DISCORD_INSTALL_STEPS,
    foreground: (conn) => discordTools(conn, o),
    background: {
      defaultSchedule: { kind: 'interval', every: '5m' },
      cycle: (conn, sink, signal) => discordCycle(conn, sink, signal, o),
    },
  };
}

/** The built-in Discord app (discord.js REST, one bot per connection). */
export const discordApp: BuiltinApp = createDiscordApp();
