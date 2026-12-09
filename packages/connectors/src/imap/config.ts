import type { ConnectionCtx, InstallStep } from '@opentruffle/shared';
import { assertNotLoopbackOrMetadataHost } from '../web/fetch.js';
import { AuthError, errorMessage, UserInputError } from './kit.js';

// ---------------------------------------------------------------------------
// IMAP/SMTP account settings: the app-password path (§4.9 "Gmail can alternatively use IMAP with
// an app password", §9 "IMAP app-password path"). Hosts default from the address's provider.
// ---------------------------------------------------------------------------

export type Security = 'tls' | 'starttls' | 'none';

export interface Endpoint {
  host: string;
  port: number;
  security: Security;
}

export interface MailAccountConfig {
  email: string;
  name?: string | undefined;
  username: string;
  password: string;
  imap: Endpoint;
  smtp: Endpoint;
  /** Folders watched by the background cycle (default INBOX). */
  folders: string[];
  /** Verify TLS certificates (default true). */
  rejectUnauthorized: boolean;
}

interface Preset {
  imap: Endpoint;
  smtp: Endpoint;
  note?: string;
}

const tls = (host: string, port = 993): Endpoint => ({ host, port, security: 'tls' });
const starttls = (host: string, port = 587): Endpoint => ({ host, port, security: 'starttls' });

const PRESETS: { domains: string[]; preset: Preset }[] = [
  {
    domains: ['gmail.com', 'googlemail.com'],
    preset: {
      imap: tls('imap.gmail.com'),
      smtp: tls('smtp.gmail.com', 465),
      note: 'Use a Google app password (2-Step Verification must be on).',
    },
  },
  {
    domains: ['icloud.com', 'me.com', 'mac.com'],
    preset: {
      imap: tls('imap.mail.me.com'),
      smtp: starttls('smtp.mail.me.com'),
      note: 'Use an app-specific password from account.apple.com.',
    },
  },
  {
    domains: ['fastmail.com', 'fastmail.fm', 'messagingengine.com'],
    preset: { imap: tls('imap.fastmail.com'), smtp: tls('smtp.fastmail.com', 465) },
  },
  {
    domains: ['yahoo.com', 'ymail.com', 'rocketmail.com'],
    preset: { imap: tls('imap.mail.yahoo.com'), smtp: tls('smtp.mail.yahoo.com', 465) },
  },
  { domains: ['aol.com'], preset: { imap: tls('imap.aol.com'), smtp: tls('smtp.aol.com', 465) } },
  { domains: ['gmx.net', 'gmx.de', 'gmx.com'], preset: { imap: tls('imap.gmx.net'), smtp: starttls('mail.gmx.net') } },
  { domains: ['web.de'], preset: { imap: tls('imap.web.de'), smtp: starttls('smtp.web.de') } },
  { domains: ['zoho.com', 'zohomail.com'], preset: { imap: tls('imap.zoho.com'), smtp: tls('smtp.zoho.com', 465) } },
  { domains: ['mailbox.org'], preset: { imap: tls('imap.mailbox.org'), smtp: tls('smtp.mailbox.org', 465) } },
  { domains: ['posteo.de', 'posteo.net'], preset: { imap: tls('posteo.de'), smtp: starttls('posteo.de') } },
];

export function presetFor(email: string): Preset | undefined {
  const domain = email.split('@')[1]?.toLowerCase();
  if (!domain) return undefined;
  return PRESETS.find((p) => p.domains.includes(domain))?.preset;
}

export const isGmailHost = (host: string) => /(^|\.)(gmail|googlemail)\.com$/i.test(host);

const securityForPort = (port: number, kind: 'imap' | 'smtp'): Security =>
  kind === 'imap' ? (port === 993 ? 'tls' : 'starttls') : port === 465 ? 'tls' : 'starttls';

function parsePort(v: string | undefined, field: string): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new UserInputError(`${field} must be a port number`);
  return n;
}

function parseSecurity(v: string | undefined): Security | undefined {
  if (!v) return undefined;
  const s = v.trim().toLowerCase();
  if (s === 'tls' || s === 'ssl') return 'tls';
  if (s === 'starttls') return 'starttls';
  if (s === 'none' || s === 'plain') return 'none';
  throw new UserInputError(`unknown security "${v}" (tls, starttls or none)`);
}

const IMAP_PORTS: Record<Security, number> = { tls: 993, starttls: 143, none: 143 };
const SMTP_PORTS: Record<Security, number> = { tls: 465, starttls: 587, none: 25 };

function assertMailHost(host: string, label: string): string {
  const trimmed = host.trim();
  try {
    assertNotLoopbackOrMetadataHost(trimmed, label);
  } catch (err) {
    throw new UserInputError(errorMessage(err));
  }
  return trimmed;
}

/** Read the account settings of a connection (install answers and secrets). */
export async function loadMailConfig(conn: ConnectionCtx): Promise<MailAccountConfig> {
  const get = async (k: string) => (await conn.secret(k))?.trim() || undefined;
  const email = await get('email');
  const password = (await conn.secret('password')) ?? undefined;
  if (!email) throw new AuthError('no email address configured; reconnect the account');
  if (!password) throw new AuthError('no password configured; reconnect the account');
  const at = email.indexOf('@');
  const domain =
    at > 0
      ? email
          .slice(at + 1)
          .trim()
          .toLowerCase()
      : '';
  if (!domain) throw new UserInputError(`"${email}" is not a valid email address`);
  const preset = presetFor(email);
  const security = parseSecurity(await get('security'));

  const imapHost = assertMailHost((await get('imap_host')) ?? preset?.imap.host ?? `imap.${domain}`, 'IMAP server');
  const imapPort =
    parsePort(await get('imap_port'), 'IMAP port') ?? (security ? IMAP_PORTS[security] : (preset?.imap.port ?? 993));
  const smtpHost = assertMailHost((await get('smtp_host')) ?? preset?.smtp.host ?? `smtp.${domain}`, 'SMTP server');
  const smtpPort =
    parsePort(await get('smtp_port'), 'SMTP port') ?? (security ? SMTP_PORTS[security] : (preset?.smtp.port ?? 465));
  const folders = ((await get('folders')) ?? 'INBOX')
    .split(',')
    .map((f) => f.trim())
    .filter(Boolean);
  const insecure = /^(1|true|yes)$/i.test((await get('allow_invalid_certificates')) ?? '');
  return {
    email,
    ...((await get('name')) ? { name: await get('name') } : {}),
    username: (await get('username')) ?? email,
    password,
    imap: { host: imapHost, port: imapPort, security: security ?? securityForPort(imapPort, 'imap') },
    smtp: { host: smtpHost, port: smtpPort, security: security ?? securityForPort(smtpPort, 'smtp') },
    folders: folders.length ? folders : ['INBOX'],
    rejectUnauthorized: !insecure,
  };
}

export const fromHeader = (c: MailAccountConfig) => (c.name ? `"${c.name.replace(/"/g, "'")}" <${c.email}>` : c.email);

export const MAIL_INSTALL_STEPS: InstallStep[] = [
  {
    type: 'text',
    id: 'email',
    label: 'Email address',
    placeholder: 'you@example.com',
    validator: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$',
  },
  {
    type: 'secret',
    id: 'password',
    label: 'App password',
    help: 'Most providers need an app-specific password for IMAP (Gmail: myaccount.google.com/apppasswords with 2-Step Verification on; iCloud: account.apple.com → App-Specific Passwords; Fastmail: Settings → Privacy & Security → App passwords).',
  },
  { type: 'text', id: 'name', label: 'Your name (for the From header)', optional: true },
  {
    type: 'text',
    id: 'imap_host',
    label: 'IMAP server',
    placeholder: 'imap.example.com',
    help: 'Leave empty for Gmail, iCloud, Fastmail, Yahoo, GMX, web.de, Zoho, mailbox.org and Posteo, or to use imap.<your domain>.',
    optional: true,
  },
  { type: 'text', id: 'imap_port', label: 'IMAP port', placeholder: '993', validator: '^\\d{1,5}$', optional: true },
  { type: 'text', id: 'smtp_host', label: 'SMTP server', placeholder: 'smtp.example.com', optional: true },
  { type: 'text', id: 'smtp_port', label: 'SMTP port', placeholder: '465', validator: '^\\d{1,5}$', optional: true },
  {
    type: 'text',
    id: 'security',
    label: 'Connection security',
    placeholder: 'tls',
    help: 'tls (implicit TLS), starttls, or none (only for servers on your own network). Default: by port.',
    validator: '^(tls|ssl|starttls|none|plain|TLS|SSL|STARTTLS|NONE|PLAIN)$',
    optional: true,
  },
  { type: 'text', id: 'username', label: 'Login name (if not the email address)', optional: true },
  {
    type: 'text',
    id: 'folders',
    label: 'Folders to watch',
    placeholder: 'INBOX',
    help: 'Comma-separated folders whose new mail feeds Home (default INBOX).',
    optional: true,
  },
  {
    type: 'text',
    id: 'allow_invalid_certificates',
    label: 'Accept self-signed certificates',
    placeholder: 'no',
    help: 'Only for your own mail server with a self-signed certificate.',
    validator: '^(yes|no|true|false)$',
    optional: true,
  },
  {
    type: 'welcome',
    markdown:
      "Your mailbox is connected. I'll watch new mail as it arrives (IMAP IDLE) and can search, read, file and — with your approval — send email.",
  },
];
