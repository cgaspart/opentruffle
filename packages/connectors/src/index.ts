import type { BuiltinApp } from '@opentruffle/shared';
import { alphavantage } from './alphavantage/index.js';
import { archive } from './archive/index.js';
import { arxiv } from './arxiv/index.js';
import { files } from './files/index.js';
import { github } from './github/index.js';
import { homeassistant } from './homeassistant/index.js';
import { notion } from './notion/index.js';
import { spotify } from './spotify/index.js';
import { createWebTools, type WebToolsDeps } from './web/index.js';

// ---------------------------------------------------------------------------
// @opentruffle/connectors (§3.2): the first-party apps implementing `BuiltinApp` in-process
// (§4.9 "Built-in connectors"), plus the web_search / web_fetch built-in tools (§4.2).
//
// Registry: one import and one array entry per connector. Chunks 6a (google, imap, caldav) and
// 6b (slack, telegram, discord) each add their lines here when they merge, e.g.
//   import { google } from './google/index.js';
// and `google,` in `builtinApps` below.
// ---------------------------------------------------------------------------

/** Every built-in app, in catalog order. Bundle ids are unique (checked in tests). */
export const builtinApps: BuiltinApp[] = [spotify, notion, github, homeassistant, files, alphavantage, arxiv, archive];

/** The web_search / web_fetch ToolProvider (§3.1 `tools(deps)`; provider "connectors/web" in §4.2). */
export function tools(deps: WebToolsDeps) {
  return createWebTools(deps);
}

export { ALPHAVANTAGE_BUNDLE_ID, alphavantage } from './alphavantage/index.js';
export { ARCHIVE_BUNDLE_ID, archive } from './archive/index.js';
export { ARXIV_BUNDLE_ID, arxiv } from './arxiv/index.js';
export { FILES_BUNDLE_ID, files } from './files/index.js';
export { GITHUB_BUNDLE_ID, github } from './github/index.js';
export { HOMEASSISTANT_BUNDLE_ID, homeassistant } from './homeassistant/index.js';
export { NOTION_BUNDLE_ID, notion } from './notion/index.js';
export { SPOTIFY_BUNDLE_ID, type SpotifyPlayerData, spotify } from './spotify/index.js';
export * from './web/index.js';
