import type { BuiltinApp } from '@opentruffle/shared';
import { alphavantage } from './alphavantage/index.js';
import { archive } from './archive/index.js';
import { arxiv } from './arxiv/index.js';
import { caldavApp } from './caldav/index.js';
import { discordApp } from './discord/index.js';
import { ebay } from './ebay/index.js';
import { feeds } from './feeds/index.js';
import { files } from './files/index.js';
import { github } from './github/index.js';
import { googleApps } from './google/index.js';
import { homeassistant } from './homeassistant/index.js';
import { imapApp } from './imap/index.js';
import { mercury } from './mercury/index.js';
import { notion } from './notion/index.js';
import { slackApp } from './slack/index.js';
import { spotify } from './spotify/index.js';
import { telegramApp } from './telegram/index.js';
import { createWebTools, type WebToolsDeps } from './web/index.js';

// ---------------------------------------------------------------------------
// @opentruffle/connectors (§3.2): the first-party apps implementing `BuiltinApp` in-process
// (§4.9 "Built-in connectors"), plus the web_search / web_fetch built-in tools (§4.2).
//
// Registry: one import and one array entry per connector. Mail + calendar (google, imap, caldav),
// messaging (slack, telegram, discord) and the remaining presets all register here.
// ---------------------------------------------------------------------------

/** Every built-in app, in catalog order. Bundle ids are unique (checked in tests). */
export const builtinApps: BuiltinApp[] = [
  ...googleApps,
  imapApp,
  caldavApp,
  slackApp,
  telegramApp,
  discordApp,
  spotify,
  notion,
  github,
  homeassistant,
  files,
  alphavantage,
  arxiv,
  archive,
  feeds,
  mercury,
  ebay,
];

/** The web_search / web_fetch ToolProvider (§3.1 `tools(deps)`; provider "connectors/web" in §4.2). */
export function tools(deps: WebToolsDeps) {
  return createWebTools(deps);
}

export { ALPHAVANTAGE_BUNDLE_ID, alphavantage } from './alphavantage/index.js';
export { ARCHIVE_BUNDLE_ID, archive } from './archive/index.js';
export { ARXIV_BUNDLE_ID, arxiv } from './arxiv/index.js';
export { caldavApp, createCaldavApp } from './caldav/index.js';
export * as discord from './discord/index.js';
export { DISCORD_APP_ID, discordApp } from './discord/index.js';
export { EBAY_BUNDLE_ID, ebay } from './ebay/index.js';
export * as feedsConnector from './feeds/index.js';
export {
  FEEDS_BUNDLE_ID,
  FEEDS_RECENT_TOOL,
  type FeedItemRecord,
  type FeedsRecentResult,
  feeds,
  parseFeed,
} from './feeds/index.js';
export { FILES_BUNDLE_ID, files } from './files/index.js';
export {
  createGithubApp,
  GITHUB_BUNDLE_ID,
  GITHUB_DEVICE_AUTHORIZATION_URL,
  GITHUB_OAUTH_CLIENT_ID,
  GITHUB_SCOPES,
  GITHUB_TOKEN_URL,
  type GithubAppOptions,
  github,
  resolveGithubClientId,
} from './github/index.js';
export { createGmailApp, createGoogleCalendarApp, gmailApp, googleApps, googleCalendarApp } from './google/index.js';
export { HOMEASSISTANT_BUNDLE_ID, homeassistant } from './homeassistant/index.js';
export { createImapApp, imapApp } from './imap/index.js';
export { MERCURY_BUNDLE_ID, mercury } from './mercury/index.js';
export { NOTION_BUNDLE_ID, notion } from './notion/index.js';
export * as slack from './slack/index.js';
export { SLACK_APP_ID, slackApp } from './slack/index.js';
export { SPOTIFY_BUNDLE_ID, type SpotifyPlayerData, spotify } from './spotify/index.js';
export * as telegram from './telegram/index.js';
export { TELEGRAM_APP_ID, telegramApp } from './telegram/index.js';
export * from './web/index.js';
