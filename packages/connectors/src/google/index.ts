import type { BuiltinApp } from '@opentruffle/shared';
import { googleCalendarApp } from './calendar-app.js';
import { gmailApp } from './gmail-app.js';

export { GOOGLE_HOSTS, GoogleClient, type GoogleClientOptions } from './api.js';
export {
  createGoogleCalendarApp,
  GCAL_APP_ID,
  type GoogleCalendarAppOptions,
  googleCalendarApp,
} from './calendar-app.js';
export { createGmailApp, GMAIL_APP_ID, type GmailAppOptions, GmailCursor, gmailApp } from './gmail-app.js';
export { CALENDAR_SCOPES, GMAIL_SCOPES, GOOGLE_AUTHORIZE_URL, GOOGLE_TOKEN_URL, googleInstallSteps } from './oauth.js';

/** Built-in Google apps (Gmail, Google Calendar). */
export const googleApps: BuiltinApp[] = [gmailApp, googleCalendarApp];
