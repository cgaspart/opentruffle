import type { BuiltinApp } from '@opentruffle/shared';
import { caldavApp } from './caldav/index.js';
import { googleApps } from './google/index.js';
import { imapApp } from './imap/index.js';

// ---------------------------------------------------------------------------
// @opentruffle/connectors (§3.2): the first-party apps implementing `BuiltinApp`.
// Chunk 6c owns this file; chunk 6a (mail + calendar) registers Gmail, Google Calendar,
// IMAP/SMTP and CalDAV here. When merging with 6c's registry keep the three imports above and
// add `...googleApps, imapApp, caldavApp` to its `builtinApps`.
// ---------------------------------------------------------------------------

/** Every built-in app, in catalog order. */
export const builtinApps: BuiltinApp[] = [...googleApps, imapApp, caldavApp];

export { caldavApp, createCaldavApp } from './caldav/index.js';
export { createGmailApp, createGoogleCalendarApp, gmailApp, googleApps, googleCalendarApp } from './google/index.js';
export { createImapApp, imapApp } from './imap/index.js';
