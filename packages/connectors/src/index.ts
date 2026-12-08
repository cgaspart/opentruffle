import type { BuiltinApp } from '@opentruffle/shared';
import { discordApp } from './discord/index.js';
import { slackApp } from './slack/index.js';
import { telegramApp } from './telegram/index.js';

// ---------------------------------------------------------------------------
// @opentruffle/connectors (§3.2): the first-party apps implementing `BuiltinApp` in-process.
//
// Registry (§8.2 row 6*): this file is owned by chunk 6c; 6a and 6b each add their imports, their
// `builtinApps` entries and their export lines here when they merge. These are 6b's (messaging).
// ---------------------------------------------------------------------------

/** Every built-in app, in catalog order. */
export const builtinApps: BuiltinApp[] = [slackApp, telegramApp, discordApp];

export * as discord from './discord/index.js';
export { DISCORD_APP_ID, discordApp } from './discord/index.js';
export * as slack from './slack/index.js';
export { SLACK_APP_ID, slackApp } from './slack/index.js';
export * as telegram from './telegram/index.js';
export { TELEGRAM_APP_ID, telegramApp } from './telegram/index.js';
