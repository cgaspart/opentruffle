export { createImapApp, IMAP_APP_ID, type ImapAppOptions, ImapCursor, imapApp, imapUrl, midUrl } from './app.js';
export { type FolderInfo, type ImapSession, imapOptions, openImap, parseMessageId } from './client.js';
export { loadMailConfig, MAIL_INSTALL_STEPS, type MailAccountConfig, presetFor } from './config.js';
export { createSmtpSender, type SmtpSender, smtpOptions } from './smtp.js';
