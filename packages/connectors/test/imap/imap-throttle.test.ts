import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { imapError } from '../../src/imap/client.js';
import { loadMailConfig } from '../../src/imap/config.js';
import { createImapApp, IMAP_APP_ID, type ImapSession, openImap } from '../../src/imap/index.js';
import { AuthError, ConnectorError, withRetry } from '../../src/imap/kit.js';
import { smtpError } from '../../src/imap/smtp.js';
import { call, fakeConn, memorySink, toolCtx } from '../mail-helpers.js';
import { fakeImap } from './fake-session.js';

const SECRETS = {
  email: 'me@example.com',
  password: 'app-pw',
  name: 'Me Myself',
  imap_host: 'imap.example.com',
  smtp_host: 'smtp.example.com',
};

describe('imapError classification', () => {
  it('classifies Gmail [ALERT] Too many simultaneous connections as retryable throttled, never AuthError', () => {
    const raw = Object.assign(new Error('Command failed'), {
      authenticationFailed: true,
      serverResponseCode: 'ALERT',
      responseStatus: 'NO',
      responseText: 'Too many simultaneous connections. (Failure)',
      response: 'A001 NO [ALERT] Too many simultaneous connections. (Failure)',
    });
    const err = imapError(raw, 'connecting to imap.gmail.com');
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err).not.toBeInstanceOf(AuthError);
    const ce = err as ConnectorError;
    expect(ce.auth).toBe(false);
    expect(ce.retryable).toBe(true);
    expect(ce.code).toBe('throttled');
    expect(ce.message).toContain('Too many simultaneous connections');
  });

  it('classifies Dovecot [UNAVAILABLE] Maximum number of connections as retryable throttled', () => {
    const raw = Object.assign(new Error('Command failed'), {
      authenticationFailed: true,
      serverResponseCode: 'UNAVAILABLE',
      responseStatus: 'NO',
      responseText: 'Maximum number of connections from user+IP exceeded (mail_max_userip_connections=10)',
    });
    const err = imapError(raw, 'connecting to mail.example.com');
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err).not.toBeInstanceOf(AuthError);
    const ce = err as ConnectorError;
    expect(ce.retryable).toBe(true);
    expect(ce.code).toBe('throttled');
    expect(ce.message).toContain('mail_max_userip_connections=10');
  });

  it('classifies [UNAVAILABLE] Temporary authentication failure as retryable unavailable, not AuthError', () => {
    const raw = Object.assign(new Error('Command failed'), {
      authenticationFailed: true,
      serverResponseCode: 'UNAVAILABLE',
      responseStatus: 'NO',
      responseText: 'Temporary authentication failure',
    });
    const err = imapError(raw, 'connecting to mail.example.com');
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err).not.toBeInstanceOf(AuthError);
    const ce = err as ConnectorError;
    expect(ce.retryable).toBe(true);
    expect(ce.code).toBe('unavailable');
    expect(ce.message).toContain('Temporary authentication failure');
  });

  it('classifies RFC 5530/9051 transient response codes [LIMIT], [INUSE], [SERVERBUG] before authenticationFailed', () => {
    const limit = imapError(
      { authenticationFailed: true, serverResponseCode: 'LIMIT', responseStatus: 'NO', responseText: 'Over limit' },
      'connecting',
    ) as ConnectorError;
    expect(limit).not.toBeInstanceOf(AuthError);
    expect(limit.retryable).toBe(true);
    expect(limit.code).toBe('throttled');

    for (const code of ['INUSE', 'SERVERBUG'] as const) {
      const err = imapError(
        { authenticationFailed: true, serverResponseCode: code, responseStatus: 'NO', responseText: 'Try later' },
        'connecting',
      ) as ConnectorError;
      expect(err).not.toBeInstanceOf(AuthError);
      expect(err.retryable).toBe(true);
      expect(err.code).toBe('unavailable');
    }
  });

  it('classifies MS365 ETHROTTLE with retryAfterMs computed from throttleReset - throttleWaited', () => {
    const raw = Object.assign(new Error('Command failed'), {
      code: 'ETHROTTLE',
      responseStatus: 'BAD',
      responseText: 'Request is throttled.',
      throttleReset: 12_000,
      throttleWaited: 2_500,
    });
    const err = imapError(raw, 'fetching INBOX') as ConnectorError;
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err).not.toBeInstanceOf(AuthError);
    expect(err.retryable).toBe(true);
    expect(err.code).toBe('throttled');
    expect(err.retryAfterMs).toBe(9_500);

    // Non-positive remaining wait omits retryAfterMs so backoff falls back to exponential.
    const exhausted = imapError(
      { code: 'ETHROTTLE', throttleReset: 1_000, throttleWaited: 2_000, responseText: 'Throttled' },
      'fetching INBOX',
    ) as ConnectorError;
    expect(exhausted.retryable).toBe(true);
    expect(exhausted.code).toBe('throttled');
    expect(exhausted.retryAfterMs).toBeUndefined();
  });

  it('classifies untagged * BYE throttle with NoConnection + reason as throttled and preserves reason', () => {
    const byeThrottle = imapError(
      {
        code: 'NoConnection',
        message: 'Connection not available',
        reason: 'Too many simultaneous connections',
      },
      'connecting to imap.gmail.com',
    ) as ConnectorError;
    expect(byeThrottle).toBeInstanceOf(ConnectorError);
    expect(byeThrottle).not.toBeInstanceOf(AuthError);
    expect(byeThrottle.retryable).toBe(true);
    expect(byeThrottle.code).toBe('throttled');
    expect(byeThrottle.message).toContain('Too many simultaneous connections');

    // Non-throttle * BYE still maps to retryable NoConnection and preserves the BYE reason.
    const byeMaint = imapError(
      {
        code: 'NoConnection',
        message: 'Connection not available',
        reason: 'Server shutting down for maintenance',
      },
      'connecting to imap.example.com',
    ) as ConnectorError;
    expect(byeMaint).toBeInstanceOf(ConnectorError);
    expect(byeMaint.retryable).toBe(true);
    expect(byeMaint.code).toBe('NoConnection');
    expect(byeMaint.message).toContain('Server shutting down for maintenance');
  });

  it('classifies throttle / rate-limit / temporary-unavailability text across responseText, reason, response and message', () => {
    const samples = [
      { authenticationFailed: true, responseText: 'Too many concurrent connections' },
      { authenticationFailed: true, responseText: 'Max simultaneous connections exceeded' },
      { authenticationFailed: true, responseText: 'Connection limit reached' },
      { authenticationFailed: true, responseText: 'Rate-limited by server' },
      { authenticationFailed: true, responseText: 'Exceeded your bandwidth limit' },
      { authenticationFailed: true, responseText: 'Client is being throttled' },
      { authenticationFailed: true, responseText: 'Temporarily unavailable, please retry' },
      { authenticationFailed: true, responseText: 'Temporary system error' },
      { authenticationFailed: true, responseText: 'Please try again later' },
      { authenticationFailed: true, responseText: 'Server overloaded' },
      { authenticationFailed: true, responseText: 'Service unavailable' },
      { authenticationFailed: true, response: 'A002 NO Too many connections from this IP' },
      { authenticationFailed: true, message: 'Server busy' },
    ];
    for (const raw of samples) {
      const err = imapError(raw, 'connecting') as ConnectorError;
      expect(err).toBeInstanceOf(ConnectorError);
      expect(err).not.toBeInstanceOf(AuthError);
      expect(err.retryable).toBe(true);
      expect(err.code).toBe('throttled');
    }
  });

  it('still maps genuine credential rejections and definitive auth response codes to AuthError', () => {
    const genuine = [
      { authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED', responseText: 'Invalid credentials' },
      { authenticationFailed: true, responseText: 'Authentication failed' },
      {
        authenticationFailed: true,
        serverResponseCode: 'ALERT',
        responseText: 'Application-specific password required',
      },
      { authenticationFailed: true, serverResponseCode: 'WEBALERT', responseText: 'Web login required' },
      { authenticationFailed: true, responseText: 'Account is disabled' },
      { authenticationFailed: true, responseText: 'Login is disabled' },
      { authenticationFailed: true, responseText: 'User is authenticated but not connected' },
      // Definitive credential codes must win even if text mentions a transient phrase.
      {
        authenticationFailed: true,
        serverResponseCode: 'AUTHENTICATIONFAILED',
        responseText: 'Invalid credentials, try again later',
      },
      { authenticationFailed: true, serverResponseCode: 'EXPIRED', responseText: 'Password expired, try again later' },
      { authenticationFailed: true, serverResponseCode: 'AUTHORIZATIONFAILED', responseText: 'Server busy' },
      { authenticationFailed: true, serverResponseCode: 'PRIVACYREQUIRED', responseText: 'TLS required' },
      { authenticationFailed: true, serverResponseCode: 'CONTACTADMIN', responseText: 'Contact admin' },
    ];
    for (const raw of genuine) {
      const err = imapError(raw, 'connecting to imap.example.com');
      expect(err).toBeInstanceOf(AuthError);
      expect((err as AuthError).auth).toBe(true);
      expect((err as AuthError).retryable).toBe(false);
    }
  });

  it('maps transient network/timeout/lock codes, not-found errors, passthrough ConnectorErrors, and fallbacks', () => {
    for (const code of [
      'ENOTFOUND',
      'ECONNREFUSED',
      'ETIMEDOUT',
      'ETIMEOUT',
      'ECONNRESET',
      'EPIPE',
      'EAI_AGAIN',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'CONNECT_TIMEOUT',
      'GREETING_TIMEOUT',
      'UPGRADE_TIMEOUT',
      'EConnectionClosed',
      'ClosedAfterConnectText',
      'ClosedAfterConnectTLS',
      'LockTimeout',
    ]) {
      const err = imapError({ code }, 'connecting') as ConnectorError;
      expect(err).toBeInstanceOf(ConnectorError);
      expect(err.retryable).toBe(true);
      expect(err.code).toBe(code);
    }

    const missing = imapError({ mailboxMissing: true }, 'opening Ghost') as ConnectorError;
    expect(missing.status).toBe(404);
    expect(missing.code).toBe('not_found');
    expect(missing.retryable).toBe(false);

    const existing = new ConnectorError('already mapped', { retryable: true, code: 'throttled' });
    expect(imapError(existing, 'ignored')).toBe(existing);

    const fallback = imapError({ reason: 'weird protocol fault' }, 'reading INBOX') as ConnectorError;
    expect(fallback.retryable).toBe(false);
    expect(fallback.auth).toBe(false);
    expect(fallback.message).toContain('weird protocol fault');
  });
});

describe('smtpError classification', () => {
  it('classifies 454 / 421 / throttle EAUTH responses as retryable throttled, not AuthError', () => {
    const e454 = smtpError({
      code: 'EAUTH',
      responseCode: 454,
      response: '454 4.7.0 Too many login attempts, please try again later.',
    }) as ConnectorError;
    expect(e454).toBeInstanceOf(ConnectorError);
    expect(e454).not.toBeInstanceOf(AuthError);
    expect(e454.retryable).toBe(true);
    expect(e454.code).toBe('throttled');

    const e421Auth = smtpError({
      code: 'EAUTH',
      responseCode: 421,
      response: '421 4.7.0 Try again later, closing connection.',
    }) as ConnectorError;
    expect(e421Auth).not.toBeInstanceOf(AuthError);
    expect(e421Auth.retryable).toBe(true);
    expect(e421Auth.code).toBe('throttled');

    const eNoCodeThrottle = smtpError({
      code: 'EAUTH',
      message: 'Invalid login: 454 4.7.0 Too many login attempts',
    }) as ConnectorError;
    expect(eNoCodeThrottle).not.toBeInstanceOf(AuthError);
    expect(eNoCodeThrottle.retryable).toBe(true);
    expect(eNoCodeThrottle.code).toBe('throttled');

    const e421 = smtpError({
      responseCode: 421,
      response: '421 4.3.2 Service not available',
    }) as ConnectorError;
    expect(e421).not.toBeInstanceOf(AuthError);
    expect(e421.retryable).toBe(true);
    expect(e421.code).toBe('throttled');
  });

  it('classifies 535/534 as AuthError, 552 as non-retryable message_too_large, and network errors as retryable', () => {
    const e535 = smtpError({
      code: 'EAUTH',
      responseCode: 535,
      response: '535 5.7.8 Username and Password not accepted',
    });
    expect(e535).toBeInstanceOf(AuthError);

    const e534 = smtpError({
      code: 'EAUTH',
      responseCode: 534,
      response: '534 5.7.9 Application-specific password required',
    });
    expect(e534).toBeInstanceOf(AuthError);

    const e552 = smtpError({
      code: 'EMESSAGE',
      responseCode: 552,
      response: '552 5.2.3 Message size exceeds fixed maximum message size',
    }) as ConnectorError;
    expect(e552).toBeInstanceOf(ConnectorError);
    expect(e552).not.toBeInstanceOf(AuthError);
    expect(e552.retryable).toBe(false);
    expect(e552.code).toBe('message_too_large');
    expect(e552.message).toMatch(/too large/i);

    for (const code of ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS']) {
      const net = smtpError({ code, message: 'socket down' }) as ConnectorError;
      expect(net.retryable).toBe(true);
      expect(net.code).toBe(code);
    }
  });
});

describe('withRetry backoff, maxMs, retryAfterMs, jitter and AbortSignal', () => {
  it('caps exponential backoff at maxMs, honors retryAfterMs, and applies deterministic jitter', async () => {
    const delays: number[] = [];
    let attempt = 0;
    const out = await withRetry(
      async () => {
        attempt++;
        if (attempt === 1) throw new ConnectorError('t1', { retryable: true });
        if (attempt === 2) throw new ConnectorError('t2', { retryable: true, retryAfterMs: 5_000 });
        if (attempt === 3) throw new ConnectorError('t3', { retryable: true, retryAfterMs: 99_000 });
        if (attempt === 4) throw new ConnectorError('t4', { retryable: true });
        return 'ok';
      },
      {
        retries: 4,
        baseMs: 1_000,
        maxMs: 6_000,
        jitter: 0.25,
        random: () => 0, // factor = 1 - 0.25 = 0.75
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );
    expect(out).toBe('ok');
    // attempt 0 -> base 1000 * 0.75 = 750
    // attempt 1 -> retryAfterMs 5000 * 0.75 = 3750
    // attempt 2 -> retryAfterMs clamped to maxMs 6000 * 0.75 = 4500
    // attempt 3 -> min(6000, 1000 * 2^3) = 6000 * 0.75 = 4500
    expect(delays).toEqual([750, 3750, 4500, 4500]);
  });

  it('keeps default jitter = 0 deterministic for existing callers', async () => {
    const delays: number[] = [];
    let attempt = 0;
    await expect(
      withRetry(
        async () => {
          attempt++;
          throw new ConnectorError('retry', { retryable: true });
        },
        {
          retries: 3,
          baseMs: 500,
          sleep: async (ms) => {
            delays.push(ms);
          },
        },
      ),
    ).rejects.toThrow('retry');
    expect(attempt).toBe(4);
    expect(delays).toEqual([500, 1000, 2000]);
  });

  it('aborts immediately when signal fires during backoff or before first attempt', async () => {
    const pre = new AbortController();
    pre.abort();
    let called = 0;
    await expect(
      withRetry(
        async () => {
          called++;
          return 'never';
        },
        { signal: pre.signal },
      ),
    ).rejects.toThrow();
    expect(called).toBe(0);

    const ac = new AbortController();
    const pending = withRetry(
      async () => {
        throw new ConnectorError('throttled', { retryable: true });
      },
      { retries: 3, baseMs: 60_000, signal: ac.signal },
    );
    setTimeout(() => ac.abort(), 5);
    const t0 = performance.now();
    await expect(pending).rejects.toThrow();
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
});

describe('openImap AbortSignal handling', () => {
  it('rejects immediately without opening a socket when already aborted', async () => {
    const cfg = await loadMailConfig(fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS }));
    const ac = new AbortController();
    ac.abort();
    await expect(openImap(cfg, { signal: ac.signal })).rejects.toThrow();
  });

  it('closes the socket and rejects cleanly when aborted during an in-flight connect', async () => {
    const sockets: import('node:net').Socket[] = [];
    const server = createServer((sock) => {
      sockets.push(sock);
      // Accept TCP connection but never send an IMAP greeting.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('unexpected address');
    try {
      const ac = new AbortController();
      const pending = openImap(
        {
          email: 'me@example.com',
          username: 'me@example.com',
          password: 'pw',
          imap: { host: '127.0.0.1', port: addr.port, security: 'none' },
          smtp: { host: '127.0.0.1', port: addr.port, security: 'none' },
          folders: ['INBOX'],
          rejectUnauthorized: false,
        },
        { signal: ac.signal, timeoutMs: 30_000 },
      );
      setTimeout(() => ac.abort(), 25);
      const t0 = performance.now();
      await expect(pending).rejects.toThrow();
      expect(performance.now() - t0).toBeLessThan(2_000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('IMAP retry and concurrency serialization', () => {
  const throttleErr = () =>
    imapError(
      {
        authenticationFailed: true,
        serverResponseCode: 'ALERT',
        responseStatus: 'NO',
        responseText: 'Too many simultaneous connections. (Failure)',
      },
      'connecting to imap.gmail.com',
    );

  it('retries throttle errors in withSession and imapCycle with backoff + jitter and 0 authFailed calls', async () => {
    const imap = fakeImap();
    imap.addFolder('INBOX');
    imap.deliver('INBOX', { subject: 'Hello after backoff' });

    const delays: number[] = [];
    let fgAttempts = 0;
    const fgApp = createImapApp({
      idle: false,
      retries: 3,
      retryBaseMs: 1_000,
      retryMaxMs: 15_000,
      retryJitter: 0.25,
      random: () => 1, // factor = 1.25
      sleep: async (ms) => {
        delays.push(ms);
      },
      connect: async () => {
        fgAttempts++;
        if (fgAttempts <= 2) throw throttleErr();
        return imap.session;
      },
    });
    const fgConn = fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS });
    const fgRes = await call(fgApp.foreground!(fgConn), 'read_message', { id: 'INBOX:1' });
    expect(fgRes.isError).toBeFalsy();
    expect(fgRes.content).toContain('Subject: Hello after backoff');
    expect(fgAttempts).toBe(3);
    expect(delays).toEqual([1250, 2500]);
    expect(fgConn.authFailures).toEqual([]);

    // Same for imapCycle (background)
    const bgDelays: number[] = [];
    let bgAttempts = 0;
    const bgApp = createImapApp({
      idle: false,
      retries: 3,
      retryBaseMs: 1_000,
      retryMaxMs: 15_000,
      retryJitter: 0.25,
      random: () => 0.5, // factor = 1.0
      sleep: async (ms) => {
        bgDelays.push(ms);
      },
      now: () => Date.UTC(2026, 11, 8, 12),
      connect: async () => {
        bgAttempts++;
        if (bgAttempts <= 2) throw throttleErr();
        return imap.session;
      },
    });
    const bgConn = fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS });
    const sink = memorySink();
    const bgRes = await bgApp.background!.cycle(bgConn, sink, new AbortController().signal);
    expect(bgRes.error).toBeUndefined();
    expect(bgRes.auth_failure).toBeFalsy();
    expect(bgRes.items).toBe(1);
    expect(bgAttempts).toBe(3);
    expect(bgDelays).toEqual([1000, 2000]);
    expect(bgConn.authFailures).toEqual([]);
  });

  it('exhausted throttle retries return a non-auth error with 0 authFailed calls', async () => {
    const delays: number[] = [];
    let attempts = 0;
    const app = createImapApp({
      idle: false,
      retries: 3,
      retryBaseMs: 500,
      retryJitter: 0,
      sleep: async (ms) => {
        delays.push(ms);
      },
      connect: async () => {
        attempts++;
        throw throttleErr();
      },
    });
    const conn = fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS });
    const toolRes = await call(app.foreground!(conn), 'list_folders', {});
    expect(toolRes.isError).toBe(true);
    expect(toolRes.content).toContain('Too many simultaneous connections');
    expect(attempts).toBe(4);
    expect(delays).toEqual([500, 1000, 2000]);
    expect(conn.authFailures).toEqual([]);

    attempts = 0;
    delays.length = 0;
    const cycleRes = await app.background!.cycle(conn, memorySink(), new AbortController().signal);
    expect(cycleRes.auth_failure).toBeFalsy();
    expect(cycleRes.error).toContain('Too many simultaneous connections');
    expect(attempts).toBe(4);
    expect(delays).toEqual([500, 1000, 2000]);
    expect(conn.authFailures).toEqual([]);
  });

  it('fails fast on real AuthError without retry and reports authFailed', async () => {
    let sleeps = 0;
    let attempts = 0;
    const app = createImapApp({
      idle: false,
      retries: 3,
      sleep: async () => {
        sleeps++;
      },
      connect: async () => {
        attempts++;
        throw imapError(
          {
            authenticationFailed: true,
            serverResponseCode: 'AUTHENTICATIONFAILED',
            responseText: 'Invalid credentials',
          },
          'connecting to imap.gmail.com',
        );
      },
    });
    const conn = fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS });
    const toolRes = await call(app.foreground!(conn), 'list_folders', {});
    expect(toolRes.isError).toBe(true);
    expect(attempts).toBe(1);
    expect(sleeps).toBe(0);
    expect(conn.authFailures).toHaveLength(1);

    attempts = 0;
    const conn2 = fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS });
    const cycleRes = await app.background!.cycle(conn2, memorySink(), new AbortController().signal);
    expect(cycleRes.auth_failure).toBe(true);
    expect(attempts).toBe(1);
    expect(sleeps).toBe(0);
    expect(conn2.authFailures).toHaveLength(1);
  });

  it('cancels retry backoff and queued semaphore wait when AbortSignal aborts', async () => {
    // 1. Cancel during retry backoff in foreground tool & background cycle
    const backoffApp = createImapApp({
      idle: false,
      retries: 3,
      retryBaseMs: 60_000,
      connect: async () => {
        throw throttleErr();
      },
    });
    const conn = fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS });

    const fgAc = new AbortController();
    const fgPending = call(backoffApp.foreground!(conn), 'list_folders', {}, toolCtx(fgAc.signal));
    setTimeout(() => fgAc.abort(), 5);
    const fgRes = await fgPending;
    expect(fgRes).toEqual({ content: 'cancelled', isError: true });
    expect(conn.authFailures).toEqual([]);

    const bgAc = new AbortController();
    const bgPending = backoffApp.background!.cycle(conn, memorySink(), bgAc.signal);
    setTimeout(() => bgAc.abort(), 5);
    const bgRes = await bgPending;
    expect(bgRes).toEqual({ items: 0 });
    expect(conn.authFailures).toEqual([]);

    // 2. Cancel while waiting in the per-connection semaphore queue
    const imap = fakeImap();
    imap.addFolder('INBOX');
    imap.deliver('INBOX', { subject: 'Held' });
    let releaseFirst!: () => void;
    let connectCount = 0;
    const gatedSession: ImapSession = {
      ...imap.session,
      async folders(withCounts) {
        if (connectCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return imap.session.folders(withCounts);
      },
    };
    const queueApp = createImapApp({
      idle: false,
      connect: async () => {
        connectCount++;
        return gatedSession;
      },
    });
    const p1 = call(queueApp.foreground!(conn), 'list_folders', {});
    await new Promise((r) => setTimeout(r, 10));
    expect(connectCount).toBe(1);

    const qAc = new AbortController();
    const p2 = call(queueApp.foreground!(conn), 'list_folders', {}, toolCtx(qAc.signal));
    const p3 = call(queueApp.foreground!(conn), 'list_folders', {});
    qAc.abort();
    expect(await p2).toEqual({ content: 'cancelled', isError: true });

    releaseFirst();
    const [r1, r3] = await Promise.all([p1, p3]);
    expect(r1.isError).toBeFalsy();
    expect(r3.isError).toBeFalsy();
    // Cancelled caller never opened a session.
    expect(connectCount).toBe(2);
  });

  it('serializes 5 parallel read_message calls invoked via separate app.foreground(conn) calls to peak concurrency 1', async () => {
    const imap = fakeImap();
    imap.addFolder('INBOX');
    for (let i = 1; i <= 5; i++) imap.deliver('INBOX', { subject: `Msg ${i}` });

    let active = 0;
    let peak = 0;
    const app = createImapApp({
      idle: false,
      connect: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        return {
          ...imap.session,
          async fetch(folder, uids, opts) {
            await new Promise((r) => setTimeout(r, 10));
            return imap.session.fetch(folder, uids, opts);
          },
          async close() {
            await imap.session.close();
            active--;
          },
        };
      },
    });
    const conn = fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS });

    // Simulate packages/apps/src/tools.ts calling app.foreground!(conn) fresh for every tool call.
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((uid) => call(app.foreground!(conn), 'read_message', { id: `INBOX:${uid}` })),
    );
    expect(peak).toBe(1);
    expect(active).toBe(0);
    for (let i = 0; i < 5; i++) {
      expect(results[i]!.isError).toBeFalsy();
      expect(results[i]!.content).toContain(`Subject: Msg ${i + 1}`);
    }
  });

  it('does not block different connections against each other and does not retry post-connect SMTP writes', async () => {
    const imap = fakeImap();
    imap.addFolder('INBOX');
    let active = 0;
    let peak = 0;
    const app = createImapApp({
      idle: false,
      connect: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 25));
        return {
          ...imap.session,
          async close() {
            await imap.session.close();
            active--;
          },
        };
      },
    });
    const conn1 = { ...fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS }), connectionId: 'conn-a' };
    const conn2 = { ...fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS }), connectionId: 'conn-b' };
    await Promise.all([
      call(app.foreground!(conn1), 'list_folders', {}),
      call(app.foreground!(conn2), 'list_folders', {}),
    ]);
    expect(peak).toBe(2);

    // Post-connect SMTP throttle must NOT be retried (non-idempotent write) and must NOT count as auth failure.
    let smtpAttempts = 0;
    const smtpApp = createImapApp({
      idle: false,
      retries: 3,
      sleep: async () => undefined,
      connect: async () => imap.session,
      smtp: () => ({
        async send() {
          smtpAttempts++;
          throw smtpError({
            code: 'EAUTH',
            responseCode: 454,
            response: '454 4.7.0 Too many login attempts, please try again later.',
          });
        },
      }),
    });
    const conn3 = fakeConn({ appId: IMAP_APP_ID, secrets: SECRETS });
    const sendRes = await call(smtpApp.foreground!(conn3), 'send_email', {
      to: 'bob@example.com',
      subject: 'Hi',
      body: 'Body',
    });
    expect(sendRes.isError).toBe(true);
    expect(smtpAttempts).toBe(1);
    expect(conn3.authFailures).toEqual([]);
  });
});
