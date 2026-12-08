import nodemailer from 'nodemailer';
import type { MailAccountConfig } from './config.js';
import { AuthError, ConnectorError, errorMessage } from './kit.js';

// ---------------------------------------------------------------------------
// SMTP submission through nodemailer 10.6.4. The message is composed once (composeMime) so the
// exact bytes sent are the ones appended to the Sent folder.
// ---------------------------------------------------------------------------

export interface SmtpSender {
  send(raw: Buffer, envelope: { from: string; to: string[] }): Promise<{ messageId?: string; accepted: string[] }>;
}

/** nodemailer transport options for an account (exported for tests). */
export function smtpOptions(c: MailAccountConfig, timeoutMs = 30_000) {
  const e = c.smtp;
  return {
    host: e.host,
    port: e.port,
    secure: e.security === 'tls',
    requireTLS: e.security === 'starttls',
    ignoreTLS: e.security === 'none',
    auth: { user: c.username, pass: c.password },
    tls: { rejectUnauthorized: c.rejectUnauthorized, servername: e.host, minVersion: 'TLSv1.2' as const },
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: 2 * timeoutMs,
  };
}

export function smtpError(err: unknown): Error {
  const e = err as { code?: string; responseCode?: number; response?: string };
  if (e?.code === 'EAUTH' || e?.responseCode === 535 || e?.responseCode === 534) {
    return new AuthError(`the SMTP server rejected the login${e.response ? ` (${e.response})` : ''}`);
  }
  if (e?.code === 'EENVELOPE')
    return new ConnectorError(`the SMTP server refused a recipient: ${e.response ?? errorMessage(err)}`);
  if (e?.code === 'ECONNECTION' || e?.code === 'ETIMEDOUT' || e?.code === 'ESOCKET' || e?.code === 'EDNS') {
    return new ConnectorError(`cannot reach the SMTP server (${e.code}): ${errorMessage(err)}`, { code: e.code });
  }
  return new ConnectorError(`sending failed: ${e?.response ?? errorMessage(err)}`);
}

export function createSmtpSender(c: MailAccountConfig): SmtpSender {
  return {
    async send(raw, envelope) {
      const transport = nodemailer.createTransport(smtpOptions(c));
      try {
        const info = await transport.sendMail({ envelope, raw });
        return {
          ...(info.messageId ? { messageId: info.messageId } : {}),
          accepted: ((info.accepted ?? []) as (string | { address: string })[]).map((a) =>
            typeof a === 'string' ? a : a.address,
          ),
        };
      } catch (err) {
        throw smtpError(err);
      } finally {
        transport.close();
      }
    },
  };
}
