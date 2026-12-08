import type { InstallStep } from '@opentruffle/shared';

// ---------------------------------------------------------------------------
// Google OAuth through a user-created OAuth client (§4.9 built-in connectors). The apps installer
// asks for the client id/secret (Google does not support dynamic client registration), runs the
// PKCE authorization-code flow and refreshes tokens; connectors only read `access_token`.
// ---------------------------------------------------------------------------

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

export const GMAIL_SCOPES = [
  // Read, compose, send, label and trash (not permanent delete).
  'https://www.googleapis.com/auth/gmail.modify',
  // Recipient lookup for find_contact.
  'https://www.googleapis.com/auth/contacts.readonly',
  'https://www.googleapis.com/auth/contacts.other.readonly',
];

export const CALENDAR_SCOPES = ['https://www.googleapis.com/auth/calendar'];

export const GOOGLE_SETUP_HELP =
  'Uses your own Google Cloud OAuth client: in console.cloud.google.com create a project, enable the API (Gmail API, Google Calendar API, People API), ' +
  'configure the consent screen, then create an OAuth client of type "Web application" whose redirect URI is the one shown in Settings → Apps. ' +
  'Publish the app ("In production"): apps left in "Testing" mode get refresh tokens that Google expires after 7 days. ' +
  'Optional: the Google account address, used for links into the Google web apps.';

export const PUBLISH_WARNING =
  'If your Google OAuth app is still in **Testing** mode, Google expires its refresh tokens after 7 days and you will be asked to reconnect. ' +
  'Publish it in the Google Cloud console (OAuth consent screen → Publish app) to keep the connection working.';

/** Install steps for a Google connector: optional account hint, OAuth, then a welcome message. */
export function googleInstallSteps(o: { scopes: string[]; welcome: string }): InstallStep[] {
  return [
    {
      type: 'text',
      id: 'account_email',
      label: 'Google account (optional)',
      placeholder: 'you@gmail.com',
      help: GOOGLE_SETUP_HELP,
      validator: '^[^\\s@]+@[^\\s@]+$',
      optional: true,
    },
    {
      type: 'oauth',
      provider: {
        authorize_url: GOOGLE_AUTHORIZE_URL,
        token_url: GOOGLE_TOKEN_URL,
        scopes: o.scopes,
        // A refresh token on every consent, and incremental grants across the Google connectors.
        extra_params: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
      },
      pkce: true,
    },
    { type: 'welcome', markdown: `${o.welcome}\n\n${PUBLISH_WARNING}` },
  ];
}
