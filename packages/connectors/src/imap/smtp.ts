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

const SMTP_THROTTLE_RE =
  /too many (?:login attempts|simultaneous connections|concurrent connections|connections|requests)|temporar(?:y|ily)\s+(?:unavailable|system error|error|failure|authentication failure|busy|overloaded)|try again later|rate[- ]?limit|throttl(?:ed|ing)|service (?:not available|unavailable)|\b421\b/i;

export function smtpError(err: unknown): Error {
  if (err instanceof ConnectorError) return err;
  const e = (err && typeof err === 'object' ? err : {}) as {
    code?: string;
    responseCode?: number;
    response?: string;
    message?: string;
  };
  const combined = [e.response, e.message].filter((s): s is string => typeof s === 'string' && s.length > 0).join('\n');
  if (e.responseCode === 552) {
    return new ConnectorError(
      `the SMTP server rejected the message as too large${e.response ? ` (${e.response})` : ''}`,
      { code: 'message_too_large' },
    );
  }
  const is4xx = typeof e.responseCode === 'number' && e.responseCode >= 400 && e.responseCode < 500;
  if (e.code === 'EAUTH') {
    if (is4xx || (e.responseCode !== 535 && e.responseCode !== 534 && SMTP_THROTTLE_RE.test(combined))) {
      return new ConnectorError(
        `the SMTP server temporarily rejected the connection${e.response ? ` (${e.response})` : ''}`,
        { retryable: true, code: 'throttled' },
      );
    }
    return new AuthError(`the SMTP server rejected the login${e.response ? ` (${e.response})` : ''}`);
  }
  if (e.responseCode === 535 || e.responseCode === 534) {
    return new AuthError(`the SMTP server rejected the login${e.response ? ` (${e.response})` : ''}`);
  }
  if (e.responseCode === 421) {
    return new ConnectorError(
      `the SMTP server temporarily refused the connection${e.response ? ` (${e.response})` : ''}`,
      { retryable: true, code: 'throttled' },
    );
  }
  if (e.code === 'EENVELOPE')
    return new ConnectorError(`the SMTP server refused a recipient: ${e.response ?? errorMessage(err)}`);
  if (e.code === 'ECONNECTION' || e.code === 'ETIMEDOUT' || e.code === 'ESOCKET' || e.code === 'EDNS') {
    return new ConnectorError(`cannot reach the SMTP server (${e.code}): ${errorMessage(err)}`, {
      retryable: true,
      code: e.code,
    });
  }
  return new ConnectorError(`sending failed: ${e.response ?? errorMessage(err)}`);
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
