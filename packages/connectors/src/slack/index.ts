import type { AppManifest, BuiltinApp, InstallStep } from '@opentruffle/shared';
import { type SlackCycleOptions, slackCycle } from './cycle.js';
import { SLACK_APP_ID, slackTools } from './tools.js';

export { SLACK_API_BASE, SlackApiError, SlackAuthError, SlackClient, SlackUncertainError } from './client.js';
export {
  parseSlackCursor,
  rememberSlackThread,
  type SlackCursorState,
  type SlackCycleOptions,
  type SlackThreadState,
  slackCycle,
  slackPriority,
} from './cycle.js';
export { renderSlackText, SlackUserCache } from './format.js';
export { SLACK_APP_ID, slackTools } from './tools.js';

/** User token scopes the Slack app needs (read + write as the user). */
export const SLACK_USER_SCOPES = [
  'channels:history',
  'channels:read',
  'groups:history',
  'groups:read',
  'im:history',
  'im:read',
  'im:write',
  'mpim:history',
  'mpim:read',
  'mpim:write',
  'users:read',
  'users:read.email',
  'search:read',
  'chat:write',
  'reactions:write',
] as const;

/** A Slack app manifest the user pastes at api.slack.com/apps → "From an app manifest". */
export const SLACK_APP_MANIFEST_YAML = `display_information:
  name: opentruffle
  description: Your personal opentruffle assistant
oauth_config:
  scopes:
    user:
${SLACK_USER_SCOPES.map((s) => `      - ${s}`).join('\n')}
settings:
  token_rotation_enabled: false
`;

export const SLACK_INSTALL_STEPS: InstallStep[] = [
  {
    type: 'secret',
    id: 'user_token',
    label: 'Slack user OAuth token (xoxp-…)',
    help: [
      'Create a Slack app for your workspace at https://api.slack.com/apps ("Create New App" → "From scratch").',
      `Under "OAuth & Permissions" add these User Token Scopes: ${SLACK_USER_SCOPES.join(', ')}.`,
      'Install the app to the workspace, then copy the "User OAuth Token" (xoxp-…) shown on that page.',
      'Add one connection per workspace.',
    ].join(' '),
  },
  {
    type: 'text',
    id: 'channels',
    label: 'Channels to watch (optional)',
    placeholder: '#general, #design',
    help: 'Comma-separated channel names or ids to bring into the background feed. Leave empty to watch every channel you are in. DMs, group DMs and mentions of you are always watched.',
    optional: true,
  },
  {
    type: 'welcome',
    markdown:
      "Slack is connected. I'll keep an eye on your DMs, mentions and channels, and I can search, read and (with your permission) send messages.",
  },
];

export const SLACK_MANIFEST: AppManifest = {
  manifest_version: 1,
  bundle_id: SLACK_APP_ID,
  name: 'Slack',
  version: '1.0.0',
  description:
    'Read, search and send Slack messages across your workspaces; brings DMs, mentions and channels into Home.',
  phosphor_icon: 'SlackLogo',
  connections: 'multi',
  install_steps: SLACK_INSTALL_STEPS,
  permissions_default: 'read_only',
  network: { egress: ['slack.com'] },
  categories: ['messaging', 'work'],
  homepage: 'https://api.slack.com/apps',
  requires_internet: true,
};

export function createSlackApp(o: SlackCycleOptions = {}): BuiltinApp {
  return {
    manifest: SLACK_MANIFEST,
    installSteps: SLACK_INSTALL_STEPS,
    foreground: (conn) => slackTools(conn, o),
    background: {
      defaultSchedule: { kind: 'interval', every: '5m' },
      cycle: (conn, sink, signal) => slackCycle(conn, sink, signal, o),
    },
  };
}

/** The built-in Slack app (user token, one connection per workspace). */
export const slackApp: BuiltinApp = createSlackApp();
