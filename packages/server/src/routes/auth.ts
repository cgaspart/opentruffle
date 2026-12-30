import { isIP } from 'node:net';
import { routes, type SettingsRepo, type SqlDb } from '@opentruffle/shared';
import { type Context, Hono } from 'hono';
import {
  type AuthEnv,
  type AuthServices,
  CLEAR_SITE_CACHE,
  clearSessionCookie,
  deviceNameFromUserAgent,
  PasskeyError,
  type Principal,
  RECENT_SIGN_IN_MS,
  type RelyingParty,
  sessionCookie,
} from '../auth/index.js';
import { HttpError, isSecureRequest, parseRequestOrigin, readJson, readParams } from '../http-util.js';
import { audit } from '../state.js';

export interface AuthRoutesDeps {
  db: SqlDb;
  auth: AuthServices;
  settings: SettingsRepo;
  now: () => number;
}

const R = routes;

/** True when the parsed URL hostname is an IP literal (IPv4 or bracketed IPv6). */
function isIpHostname(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return isIP(bare) !== 0;
}

/** The relying party for a WebAuthn ceremony: the host the PWA was opened on. */
function relyingParty(c: Context): RelyingParty {
  const parsed = parseRequestOrigin(c);
  if (!parsed) throw new HttpError(400, 'invalid_host', 'invalid Host header');
  if (isIpHostname(parsed.hostname)) {
    const bare = parsed.hostname.replace(/^\[|\]$/g, '');
    const u = new URL(parsed.origin);
    const loopback = bare === '::1' || bare.startsWith('127.');
    const localhostUrl = `${u.protocol}//localhost${u.port ? `:${u.port}` : ''}`;
    throw new HttpError(
      400,
      'passkey_invalid_host',
      loopback
        ? `Passkeys cannot be used on an IP address; open ${localhostUrl} (or your HTTPS address) instead.`
        : 'Passkeys require a domain name (such as localhost or your HTTPS address), not an IP address.',
    );
  }
  return { rpID: parsed.hostname, origin: parsed.origin };
}

function requireSession(p: Principal): Extract<Principal, { kind: 'session' }> {
  if (p.kind !== 'session') throw new HttpError(403, 'session_required', 'sign in from the app to do this');
  return p;
}

/**
 * A session that signed in within RECENT_SIGN_IN_MS. Minting recovery credentials (fresh recovery
 * codes, a new passkey) with an old cookie would let whoever holds an unlocked device take the
 * account over (a recovery code resets the passphrase and signs every other device out). The
 * contract gives these routes no `current` passphrase field, so the PWA signs in again instead.
 */
function requireRecentSession(p: Principal, now: number): Extract<Principal, { kind: 'session' }> {
  const s = requireSession(p);
  if (now - s.createdAt > RECENT_SIGN_IN_MS) {
    throw new HttpError(403, 'reauth_required', 'sign in again (passphrase or passkey) to do this');
  }
  return s;
}

/** `/auth/*` (§3.4 Auth and devices; D7: passphrase + passkeys + recovery codes). */
export function authRoutes(d: AuthRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { auth } = d;
  let setupInFlight = false;

  /** Start a session (and a device unless the caller is already signed in on one) and set the cookie. */
  const signIn = (c: Context<AuthEnv>, o: { deviceId?: string | null; deviceName?: string | undefined }) => {
    const ua = c.req.header('user-agent') ?? null;
    const current = c.get('principal');
    // Re-authenticating from an already signed-in browser (including with a synced passkey from
    // another device) keeps the current session's device instead of jumping to another device row.
    let deviceId = current.kind === 'session' ? current.deviceId : null;
    if (!deviceId && o.deviceId && auth.sessions.device(o.deviceId)) deviceId = o.deviceId;
    if (!deviceId) deviceId = auth.sessions.createDevice(o.deviceName?.trim() || deviceNameFromUserAgent(ua), ua).id;
    if (current.kind === 'session') auth.sessions.revoke(current.token);
    const { token, info } = auth.sessions.create(deviceId);
    c.header(
      'set-cookie',
      sessionCookie(token, { expiresAt: info.expires_at, now: d.now(), secure: isSecureRequest(c) }),
    );
    return { info, token };
  };

  app.get(R['GET /auth/status'].path, (c) => {
    const p = c.get('principal');
    return c.json({
      setup_complete: auth.passphrase.exists(),
      authenticated: p.kind !== 'anonymous',
      device_id: p.kind === 'session' ? p.deviceId : null,
    });
  });

  app.post(R['POST /auth/setup'].path, async (c) => {
    const body = await readJson(c, R['POST /auth/setup'].body);
    // Validate all inputs (including timezone) before hashing or modifying the database.
    const patch: Parameters<SettingsRepo['patch']>[0] = {};
    if (body.user_name !== undefined) patch.user_name = body.user_name;
    if (body.assistant_name) patch.assistant_name = body.assistant_name;
    if (body.timezone) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: body.timezone });
        patch.timezone = body.timezone;
      } catch {
        throw new HttpError(400, 'invalid_timezone', `unknown time zone: ${body.timezone}`);
      }
    }
    if (setupInFlight || auth.passphrase.exists()) {
      throw new HttpError(409, 'already_setup', 'this box is already set up; sign in instead');
    }
    setupInFlight = true;
    let committed: Awaited<
      ReturnType<
        typeof auth.passphrase.setInitial<{
          recovery_codes: string[];
          session: { device_id: string; expires_at: number };
          token: string;
        }>
      >
    >;
    try {
      const ua = c.req.header('user-agent') ?? null;
      committed = await auth.passphrase.setInitial(body.passphrase, () => {
        if (Object.keys(patch).length) d.settings.patch(patch);
        const recovery_codes = auth.recovery.regenerate();
        const device = auth.sessions.createDevice(body.device_name?.trim() || deviceNameFromUserAgent(ua), ua);
        const { token, info: session } = auth.sessions.create(device.id);
        audit(d.db, { now: d.now }, 'user', 'auth.setup', session.device_id);
        return { recovery_codes, session, token };
      });
    } finally {
      setupInFlight = false;
    }
    if (!committed.ok) {
      throw new HttpError(409, 'already_setup', 'this box is already set up; sign in instead');
    }
    const { recovery_codes, session, token } = committed.result;
    c.header(
      'set-cookie',
      sessionCookie(token, { expiresAt: session.expires_at, now: d.now(), secure: isSecureRequest(c) }),
    );
    return c.json({ session, recovery_codes }, 201);
  });

  app.post(R['POST /auth/login'].path, async (c) => {
    const body = await readJson(c, R['POST /auth/login'].body);
    if (!(await auth.passphrase.verify(body.passphrase))) {
      audit(d.db, { now: d.now }, 'anonymous', 'auth.login_failed', null);
      throw new HttpError(401, 'invalid_credentials', 'wrong passphrase');
    }
    const { info: session, token } = signIn(c, { deviceName: body.device_name });
    audit(d.db, { now: d.now }, 'user', 'auth.login', session.device_id);
    // `return_token` (the CLI, which has no cookie jar): the same session token as the cookie, sent
    // back as `Cookie: ot_session=<token>`. Browsers never ask for it, so it is not exposed to page JS.
    return c.json({ session, ...(body.return_token === true ? { token } : {}) });
  });

  app.post(R['POST /auth/passkey/register/options'].path, async (c) => {
    const body = await readJson(c, R['POST /auth/passkey/register/options'].body);
    const p = requireRecentSession(c.get('principal'), d.now());
    const options = await auth.passkeys.registrationOptions(relyingParty(c), {
      deviceId: p.deviceId,
      ...(body.label ? { label: body.label } : {}),
    });
    return c.json(options);
  });

  app.post(R['POST /auth/passkey/register/verify'].path, async (c) => {
    const body = await readJson(c, R['POST /auth/passkey/register/verify'].body);
    const p = requireRecentSession(c.get('principal'), d.now());
    try {
      const r = await auth.passkeys.verifyRegistration(relyingParty(c), body.response, {
        deviceId: p.deviceId,
        ...(body.label ? { label: body.label } : {}),
      });
      if (r.verified) audit(d.db, { now: d.now }, 'user', 'auth.passkey_registered', r.credentialId);
      return c.json({ verified: r.verified, ...(r.credentialId ? { credential_id: r.credentialId } : {}) });
    } catch (err) {
      if (err instanceof PasskeyError) throw new HttpError(400, 'passkey_invalid', err.message);
      throw err;
    }
  });

  app.post(R['POST /auth/passkey/login/options'].path, async (c) => {
    await readJson(c, R['POST /auth/passkey/login/options'].body);
    const rp = relyingParty(c);
    if (auth.passkeys.count() === 0) throw new HttpError(404, 'no_passkeys', 'no passkey is registered');
    return c.json(await auth.passkeys.authenticationOptions(rp));
  });

  app.post(R['POST /auth/passkey/login/verify'].path, async (c) => {
    const body = await readJson(c, R['POST /auth/passkey/login/verify'].body);
    let r: Awaited<ReturnType<typeof auth.passkeys.verifyAuthentication>>;
    try {
      r = await auth.passkeys.verifyAuthentication(relyingParty(c), body.response);
    } catch (err) {
      if (err instanceof PasskeyError) throw new HttpError(401, 'passkey_invalid', err.message);
      throw err;
    }
    if (!r.verified) {
      audit(d.db, { now: d.now }, 'anonymous', 'auth.passkey_failed', null);
      throw new HttpError(401, 'passkey_invalid', 'passkey not recognised');
    }
    const session = signIn(c, { deviceId: r.deviceId ?? null, deviceName: body.device_name }).info;
    audit(d.db, { now: d.now }, 'user', 'auth.passkey_login', r.credentialId);
    return c.json({ verified: true, session, ...(r.credentialId ? { credential_id: r.credentialId } : {}) });
  });

  app.post(R['POST /auth/recovery'].path, async (c) => {
    const body = await readJson(c, R['POST /auth/recovery'].body);
    if (!auth.recovery.consume(body.code)) {
      audit(d.db, { now: d.now }, 'anonymous', 'auth.recovery_failed', null);
      throw new HttpError(401, 'invalid_recovery_code', 'that recovery code is not valid');
    }
    await auth.passphrase.set(body.new_passphrase);
    // Whoever lost the passphrase may have lost a device too: sign everything else out and revoke passkeys.
    auth.sessions.revokeAllExcept(null);
    auth.passkeys.revokeAll();
    const recovery_codes = auth.recovery.regenerate();
    const session = signIn(c, { deviceName: body.device_name }).info;
    audit(d.db, { now: d.now }, 'user', 'auth.recovered', session.device_id);
    return c.json({ session, recovery_codes });
  });

  app.post(R['POST /auth/logout'].path, (c) => {
    const p = c.get('principal');
    if (p.kind === 'session') auth.sessions.signOut(p.token);
    c.header('set-cookie', clearSessionCookie(isSecureRequest(c)));
    c.header('clear-site-data', CLEAR_SITE_CACHE);
    return c.json({ ok: true as const });
  });

  app.post(R['POST /auth/passphrase'].path, async (c) => {
    const body = await readJson(c, R['POST /auth/passphrase'].body);
    const p = c.get('principal');
    if (!(await auth.passphrase.verify(body.current))) {
      throw new HttpError(403, 'invalid_credentials', 'the current passphrase is wrong');
    }
    await auth.passphrase.set(body.new);
    auth.sessions.revokeAllExcept(p.kind === 'session' ? p.sessionId : null);
    audit(d.db, { now: d.now }, 'user', 'auth.passphrase_changed', null);
    return c.json({ ok: true as const });
  });

  app.get(R['GET /auth/passkeys'].path, (c) => c.json({ passkeys: auth.passkeys.list() }));

  app.delete(R['DELETE /auth/passkeys/:id'].path, (c) => {
    const { id } = readParams(c, R['DELETE /auth/passkeys/:id'].params);
    if (!auth.passkeys.remove(id)) throw new HttpError(404, 'not_found', 'no such passkey');
    audit(d.db, { now: d.now }, 'user', 'auth.passkey_removed', id);
    return c.json({ ok: true as const });
  });

  app.post(R['POST /auth/recovery-codes'].path, (c) => {
    requireRecentSession(c.get('principal'), d.now());
    const recovery_codes = auth.recovery.regenerate();
    audit(d.db, { now: d.now }, 'user', 'auth.recovery_codes_regenerated', null);
    return c.json({ recovery_codes });
  });

  return app;
}
