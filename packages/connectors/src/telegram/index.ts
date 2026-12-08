import type { AppManifest, BuiltinApp, InstallStep } from '@opentruffle/shared';
import { type TelegramCycleOptions, telegramCycle } from './cycle.js';
import { TELEGRAM_APP_ID, telegramTools } from './tools.js';

export {
  createTelegramApi,
  grammyFetch,
  TELEGRAM_API_ROOT,
  TelegramAuthError,
  TelegramConflictError,
} from './client.js';
export { parseAllowedChats, type TelegramCycleOptions, telegramCycle } from './cycle.js';
export { splitMessage, telegramPriority } from './format.js';
export { STORE_FILE as TELEGRAM_STORE_FILE, TelegramStore } from './store.js';
export { resolveChat, TELEGRAM_APP_ID, telegramTools } from './tools.js';

export const TELEGRAM_INSTALL_STEPS: InstallStep[] = [
  {
    type: 'secret',
    id: 'bot_token',
    label: 'Bot token from @BotFather',
    help: 'In Telegram, open @BotFather, send /newbot and follow the prompts, then paste the token it gives you (123456:ABC…). Send your new bot a message so it can reach you. To let it read group messages, add it to the group and use /setprivacy → Disable in @BotFather. The same bot can also deliver notifications (Settings → Notifications).',
  },
  {
    type: 'text',
    id: 'allowed_chats',
    label: 'Only accept these chats (optional)',
    placeholder: '@yourname, -1001234567890',
    help: 'Anyone can message a bot. List the chat ids or @usernames whose messages it should read; leave empty to read every chat.',
    optional: true,
  },
  {
    type: 'welcome',
    markdown:
      "Telegram is connected. Messages to your bot (and in groups it's in) now reach me, and I can reply through the bot with your permission.",
  },
];

export const TELEGRAM_MANIFEST: AppManifest = {
  manifest_version: 1,
  bundle_id: TELEGRAM_APP_ID,
  name: 'Telegram',
  version: '1.0.0',
  description: 'A Telegram bot of your own: reads messages sent to it and in its groups, and sends messages for you.',
  phosphor_icon: 'TelegramLogo',
  connections: 'multi',
  install_steps: TELEGRAM_INSTALL_STEPS,
  permissions_default: 'read_only',
  network: { egress: ['api.telegram.org'] },
  categories: ['messaging'],
  homepage: 'https://core.telegram.org/bots',
  requires_internet: true,
};

export function createTelegramApp(o: TelegramCycleOptions = {}): BuiltinApp {
  return {
    manifest: TELEGRAM_MANIFEST,
    installSteps: TELEGRAM_INSTALL_STEPS,
    foreground: (conn) => telegramTools(conn, o),
    background: {
      defaultSchedule: { kind: 'interval', every: '1m' },
      cycle: (conn, sink, signal) => telegramCycle(conn, sink, signal, o),
    },
  };
}

/** The built-in Telegram app (grammY, one bot per connection). */
export const telegramApp: BuiltinApp = createTelegramApp();
