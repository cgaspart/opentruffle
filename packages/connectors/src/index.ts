import type { BuiltinApp } from '@opentruffle/shared';
import { caldavApp } from './caldav/index.js';
import { discordApp } from './discord/index.js';
import { googleApps } from './google/index.js';
import { imapApp } from './imap/index.js';
import { slackApp } from './slack/index.js';
import { telegramApp } from './telegram/index.js';

// ---------------------------------------------------------------------------
// @opentruffle/connectors (§3.2): the first-party apps implementing `BuiltinApp` in-process.
//
// Registry (§8.2 row 6*): this file is owned by chunk 6c; 6a (mail + calendar) and 6b (messaging)
// register their apps here.
// ---------------------------------------------------------------------------

/** Every built-in app, in catalog order. */
export const builtinApps: BuiltinApp[] = [...googleApps, imapApp, caldavApp, slackApp, telegramApp, discordApp];

export { caldavApp, createCaldavApp } from './caldav/index.js';
export * as discord from './discord/index.js';
export { DISCORD_APP_ID, discordApp } from './discord/index.js';
export { createGmailApp, createGoogleCalendarApp, gmailApp, googleApps, googleCalendarApp } from './google/index.js';
export { createImapApp, imapApp } from './imap/index.js';
export * as slack from './slack/index.js';
export { SLACK_APP_ID, slackApp } from './slack/index.js';
export * as telegram from './telegram/index.js';
export { TELEGRAM_APP_ID, telegramApp } from './telegram/index.js';
