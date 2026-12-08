import type { BuiltinApp } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AppsConvoPort,
  type AppsModule,
  OAuthError,
  setupRequest,
  signInRequest,
  tools,
  type UserActionRequest,
} from '../src/index.js';
import { apps, type Harness, harness, toolCtx } from './helpers.js';

/** Records what apps reports to Convo (the agent's UserActions in production). */
function recordingPort() {
  const ended: { id: string; app_id: string; connection_id: string | null; status: string; error: string | null }[] =
    [];
  const signIns: UserActionRequest[] = [];
  const removed: { appId: string; connectionId?: string | null }[] = [];
  const signedIn: { appId: string; connectionId: string }[] = [];
  const port: AppsConvoPort = {
    installEnded: (s) => void ended.push({ ...s }),
    needsSignIn: (r) => void signIns.push(r),
    signedIn: (o) => void signedIn.push(o),
    removed: (o) => void removed.push(o),
  };
  return { port, ended, signIns, signedIn, removed };
}

let m: AppsModule;
const box: { m?: AppsModule } = {};

/** A built-in app with a secret install step and a tool the test can make fail on auth. */
const weather: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: 'dev.opentruffle.test.weather',
    connections: 'multi',
    name: 'Weather',
    requires_internet: false,
  },
  foreground: (conn) => [
    {
      name: 'forecast',
      description: 'Forecast',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      async execute() {
        return { content: 'sunny' };
      },
    },
    {
      name: 'revoked',
      description: 'Fails like a revoked grant three times over',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      async execute() {
        for (let i = 0; i < 3; i++) await box.m!.runtime.authFailed(conn.connectionId, 'grant revoked');
        return { content: 'the service refused the token', isError: true, data: { code: 401 } };
      },
    },
    {
      name: 'refused',
      description: 'The token refresh is refused once',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      async execute() {
        throw new OAuthError('invalid_grant: token expired', 'invalid_grant', 400);
      },
    },
  ],
  installSteps: [{ type: 'secret', id: 'api_key', label: 'API key' }],
};

async function install(label = 'Home'): Promise<string> {
  const s = await m.install({ source: 'dev.opentruffle.test.weather', label });
  await m.installer.settled(s.id);
  await m.installer.answer(s.id, { api_key: 'k' });
  const done = (await m.installer.settled(s.id))!;
  expect(done.status).toBe('done');
  return done.connection_id!;
}

describe('Convo prompts from apps (C5)', () => {
  let h: Harness;
  let rec: ReturnType<typeof recordingPort>;

  beforeEach(() => {
    h = harness({ builtinApps: [weather] });
    rec = recordingPort();
    m = apps(h, { convo: rec.port });
    box.m = m;
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
  });

  it('app_install asks for the waiting step inline and reports how the session ends', async () => {
    const provider = tools({ ...h, apps: m });
    const appInstall = provider.tools({ threadKind: 'main' }).find((t) => t.name === 'app_install')!;
    expect(appInstall.description).toMatch(/setup prompt appears in the conversation/);
    const res = await appInstall.execute({ source: 'dev.opentruffle.test.weather' }, toolCtx());
    expect(res.isError).toBeUndefined();
    expect(res.content).toMatch(/A setup prompt is shown in the conversation/);
    const data = res.data as { session_id: string; connection_id: string; user_action: UserActionRequest };
    expect(data.user_action).toEqual({
      type: 'setup',
      app_id: 'dev.opentruffle.test.weather',
      app_name: 'Weather',
      connection_id: data.connection_id,
      install_session_id: data.session_id,
      prompt_type: 'form',
      source: 'dev.opentruffle.test.weather',
      title: 'Finish setting up Weather',
      detail: 'Weather needs a few details from you before I can use it.',
    });
    expect(data.connection_id).toEqual(expect.any(String));
    expect(rec.ended).toEqual([]);

    await m.installer.answer(data.session_id, { api_key: 'k' });
    await m.installer.settled(data.session_id);
    expect(rec.ended).toEqual([
      expect.objectContaining({
        id: data.session_id,
        app_id: 'dev.opentruffle.test.weather',
        connection_id: data.connection_id,
        status: 'done',
        error: null,
      }),
    ]);
    // Clients only hear about sessions that ended without finishing.
    expect(h.events.filter((e) => e.type === 'app.install_ended')).toEqual([]);
  });

  it('reports a cancelled session once, and sessions that expire unfinished', async () => {
    const s = await m.install({ source: 'dev.opentruffle.test.weather' });
    await m.installer.settled(s.id);
    await m.installer.cancel(s.id);
    await m.installer.cancel(s.id);
    expect(rec.ended).toEqual([expect.objectContaining({ id: s.id, status: 'cancelled' })]);
    expect(h.events.filter((e) => e.type === 'app.install_ended').map((e) => e.payload)).toEqual([
      {
        session_id: s.id,
        app_id: 'dev.opentruffle.test.weather',
        connection_id: s.connection_id,
        status: 'cancelled',
        error: rec.ended[0]!.error,
      },
    ]);

    const stale = await m.install({ source: 'dev.opentruffle.test.weather', label: 'Cabin' });
    await m.installer.settled(stale.id);
    h.clock.advance(25 * 3600_000);
    // Starting another session sweeps the stale one.
    const next = await m.install({ source: 'dev.opentruffle.test.weather', label: 'Office' });
    await m.installer.settled(next.id);
    await new Promise((r) => setTimeout(r, 20));
    expect(rec.ended).toContainEqual(
      expect.objectContaining({
        id: stale.id,
        status: 'cancelled',
        error: 'The setup expired before it was finished.',
      }),
    );
    expect(h.events.filter((e) => e.type === 'app.install_ended').map((e) => e.payload)).toContainEqual(
      expect.objectContaining({
        session_id: stale.id,
        status: 'cancelled',
        error: 'The setup expired before it was finished.',
      }),
    );
    expect(m.installer.get(stale.id)).toBeUndefined();
  });

  it('asks for a new sign-in in Convo when a connection trips A5, and on calls while it waits', async () => {
    const id = await install();
    const res = await m.callTool('weather.home.revoked', {}, toolCtx());
    expect(m.repo.connection(id)!.status).toBe('needs_auth');
    expect(rec.signIns).toEqual([
      signInRequest({
        appId: 'dev.opentruffle.test.weather',
        appName: 'Weather',
        connection: { id, label: 'Home' },
        detail: 'grant revoked',
      }),
    ]);
    // The failing call itself carries the prompt (the agent turns its chip into it).
    expect(res).toMatchObject({
      isError: true,
      content: expect.stringMatching(/needs the user to sign in again. They can sign in again from the prompt/),
      data: { code: 401, user_action: { type: 'oauth', connection_id: id, title: 'Sign in to Weather again' } },
    });

    const blocked = await m.callTool('weather.home.forecast', {}, toolCtx());
    expect(blocked).toMatchObject({
      isError: true,
      content: expect.stringContaining('Weather (Home) needs the user to sign in again.'),
      data: {
        user_action: {
          type: 'oauth',
          app_id: 'dev.opentruffle.test.weather',
          connection_id: id,
          install_session_id: null,
        },
      },
    });
    expect(rec.signIns).toHaveLength(1);
  });

  it('does not ask for a sign-in on a single refused refresh while the connection is still ok', async () => {
    const id = await install();
    const res = await m.callTool('weather.home.refused', {}, toolCtx());
    expect(m.repo.connection(id)!.status).toBe('ok');
    expect(res).toEqual({
      isError: true,
      content: 'Weather (Home) could not sign in: invalid_grant: token expired',
    });
    expect(rec.signIns).toEqual([]);

    // The third refusal in a row trips A5: now the call carries the prompt.
    await m.callTool('weather.home.refused', {}, toolCtx());
    const third = await m.callTool('weather.home.refused', {}, toolCtx());
    expect(m.repo.connection(id)!.status).toBe('needs_auth');
    expect(third).toMatchObject({
      isError: true,
      data: { user_action: { type: 'oauth', connection_id: id, title: 'Sign in to Weather again' } },
    });
    expect(rec.signIns).toHaveLength(1);
  });

  it('reports a connection that works again without a reconnect, like the Home card', async () => {
    const id = await install();
    await m.callTool('weather.home.revoked', {}, toolCtx());
    expect(m.repo.connection(id)!.status).toBe('needs_auth');
    expect(rec.signedIn).toEqual([]);
    // A call or background cycle that was already in flight succeeds.
    await m.runtime.authOk(id);
    expect(m.repo.connection(id)!.status).toBe('ok');
    expect(rec.signedIn).toEqual([{ appId: 'dev.opentruffle.test.weather', connectionId: id }]);
    const reconnected = () => h.events.filter((e) => e.type === 'app.reconnected').map((e) => e.payload);
    expect(reconnected()).toEqual([{ app_id: 'dev.opentruffle.test.weather', connection_id: id }]);
    // A connection that was never paused reports nothing.
    await m.runtime.authFailed(id, 'blip');
    await m.runtime.authOk(id);
    expect(rec.signedIn).toHaveLength(1);
    expect(reconnected()).toHaveLength(1);
  });

  it('reports removed connections and uninstalled apps', async () => {
    const a = await install('Home');
    await install('Cabin');
    await m.removeConnection(a);
    expect(rec.removed).toEqual([{ appId: 'dev.opentruffle.test.weather', connectionId: a }]);
    await m.uninstall('dev.opentruffle.test.weather');
    expect(rec.removed.at(-1)).toEqual({ appId: 'dev.opentruffle.test.weather' });
  });

  it('never fails an install because the port threw', async () => {
    await m.close();
    h.cleanup();
    h = harness({ builtinApps: [weather] });
    const boom = () => {
      throw new Error('agent unavailable');
    };
    m = apps(h, { convo: { installEnded: boom, needsSignIn: boom, signedIn: boom, removed: boom } });
    box.m = m;
    const id = await install();
    expect(m.repo.connection(id)).toBeDefined();
    expect(await m.removeConnection(id)).toBe(true);
  });
});

describe('prompt builders', () => {
  it('treats sign-in prompts as oauth and everything else as setup', () => {
    const base = { sessionId: 's', appId: 'a.b', appName: 'Ab', connectionId: 'c', source: 'a.b' };
    for (const t of ['oauth', 'device_code', 'browser_login']) {
      expect(setupRequest({ ...base, promptType: t })).toMatchObject({ type: 'oauth', title: 'Sign in to Ab' });
    }
    for (const t of ['form', 'files', null]) {
      expect(setupRequest({ ...base, promptType: t })).toMatchObject({ type: 'setup', title: 'Finish setting up Ab' });
    }
    expect(signInRequest({ appId: 'a.b', appName: 'Ab', connection: { id: 'c', label: 'Work' } }).detail).toBe(
      'Work: its sign-in stopped working. Sign in again so I can keep using it.',
    );
  });
});
