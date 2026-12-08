import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StoredSecrets } from '../src/connections.js';
import {
  type AppsModule,
  appSettingsPath,
  authServerMetadataUrls,
  buildAuthorizeUrl,
  canonicalResource,
  discoverResource,
  fetchAuthServerMetadata,
  OAuthError,
  parseWwwAuthenticate,
  pkceChallenge,
  pkcePair,
  planForMcpServer,
  protectedResourceMetadataUrls,
  refreshTokens,
  remoteBundleId,
  resourceCovers,
  signInCardKey,
  tokenExpired,
  validateResponseIssuer,
} from '../src/index.js';
import { apps, type Harness, harness, toolCtx } from './helpers.js';
import { type MockAuthServer, startMockAuthServer } from './mock-servers.js';

const notesTools = [
  {
    name: 'search',
    description: 'Search notes',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    call: (a: Record<string, unknown>) => `found 2 notes for ${String(a.q)}`,
  },
  {
    name: 'pay',
    description: 'Pay an invoice',
    _meta: { 'dev.opentruffle/payment': true },
    call: () => 'paid',
  },
];

describe('OAuth helpers', () => {
  it('PKCE S256 pairs', () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(pkceChallenge(verifier));
    // RFC 7636 appendix B test vector.
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('parses WWW-Authenticate challenges', () => {
    expect(
      parseWwwAuthenticate('Bearer resource_metadata="https://x/.well-known/oauth-protected-resource", scope="a b"'),
    ).toEqual({ resource_metadata: 'https://x/.well-known/oauth-protected-resource', scope: 'a b' });
    expect(parseWwwAuthenticate(null)).toEqual({});
  });

  it('builds well-known URLs (RFC 9728, RFC 8414 + OIDC)', () => {
    expect(protectedResourceMetadataUrls('https://mcp.example.com/v1/mcp')).toEqual([
      'https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp',
      'https://mcp.example.com/.well-known/oauth-protected-resource',
    ]);
    expect(authServerMetadataUrls('https://auth.example.com/tenant')).toEqual([
      'https://auth.example.com/.well-known/oauth-authorization-server/tenant',
      'https://auth.example.com/.well-known/openid-configuration/tenant',
      'https://auth.example.com/tenant/.well-known/openid-configuration',
    ]);
    expect(authServerMetadataUrls('https://auth.example.com')).toEqual([
      'https://auth.example.com/.well-known/oauth-authorization-server',
      'https://auth.example.com/.well-known/openid-configuration',
    ]);
  });

  it('canonicalises resources', () => {
    expect(canonicalResource('HTTPS://MCP.Example.com/mcp/#frag')).toBe('https://mcp.example.com/mcp');
    expect(resourceCovers('https://mcp.example.com', 'https://mcp.example.com/mcp')).toBe(true);
    expect(resourceCovers('https://mcp.example.com/other', 'https://mcp.example.com/mcp')).toBe(false);
  });

  it('builds the authorization request with PKCE, state and the resource indicator', () => {
    const url = new URL(
      buildAuthorizeUrl(
        {
          authorizeUrl: 'https://as.example/authorize?prompt=consent',
          tokenUrl: 'https://as.example/token',
          issParameterSupported: true,
          client: { client_id: 'c1' },
          scopes: ['a', 'b'],
          resource: 'https://mcp.example/mcp',
          tokenAuthMethod: 'none',
        },
        { state: 's1', challenge: 'ch', redirectUri: 'https://box/api/oauth/callback' },
      ),
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      prompt: 'consent',
      response_type: 'code',
      client_id: 'c1',
      redirect_uri: 'https://box/api/oauth/callback',
      scope: 'a b',
      state: 's1',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      resource: 'https://mcp.example/mcp',
    });
  });

  it('validates the iss response parameter (RFC 9207)', () => {
    const plan = { issuer: 'https://as.example', issParameterSupported: true };
    expect(() => validateResponseIssuer(plan, 'https://as.example')).not.toThrow();
    expect(() => validateResponseIssuer(plan, undefined)).toThrow(/missing the iss/);
    expect(() => validateResponseIssuer(plan, 'https://evil')).toThrow(/expected https:\/\/as.example/);
    expect(() => validateResponseIssuer({ ...plan, issParameterSupported: false }, undefined)).not.toThrow();
  });

  it('treats tokens close to expiry as expired', () => {
    expect(tokenExpired(undefined, 0)).toBe(true);
    expect(tokenExpired({ access_token: 'a', token_type: 'Bearer' }, 1e12)).toBe(false);
    expect(tokenExpired({ access_token: 'a', token_type: 'Bearer', expires_at: 100_000 }, 30_000)).toBe(false);
    expect(tokenExpired({ access_token: 'a', token_type: 'Bearer', expires_at: 100_000 }, 50_000)).toBe(true);
  });

  it('names remote servers by reversed host', () => {
    expect(remoteBundleId('https://mcp.notion.com/mcp')).toBe('mcp.com.notion.mcp');
    expect(remoteBundleId('http://127.0.0.1:8123/mcp')).toBe('mcp.1.0.0.127.p8123');
  });
});

describe('OAuth against a mock authorization server', () => {
  let as: MockAuthServer;
  const http = { fetch: (...a: Parameters<typeof fetch>) => fetch(...a), now: () => Date.now(), dev: true };
  beforeEach(async () => {
    as = await startMockAuthServer(notesTools);
  });
  afterEach(async () => {
    await as.close();
  });

  it('discovers the protected resource and authorization server, then registers a client', async () => {
    const d = await discoverResource(as.mcpUrl, http);
    expect(d).toMatchObject({ resource: as.mcpUrl, issuer: as.issuer, challengeScope: 'notes.read' });
    const meta = await fetchAuthServerMetadata(as.issuer, http);
    expect(meta.token_endpoint).toBe(`${as.issuer}/token`);
    const plan = await planForMcpServer(
      as.mcpUrl,
      { redirectUri: 'https://box/api/oauth/callback', clientName: 'opentruffle (test)' },
      http,
    );
    expect(plan).toMatchObject({
      issuer: as.issuer,
      issParameterSupported: true,
      scopes: ['notes.read'],
      resource: as.mcpUrl,
      tokenAuthMethod: 'none',
    });
    expect(as.clients.get(plan.client.client_id)).toEqual({
      redirect_uris: ['https://box/api/oauth/callback'],
      client_name: 'opentruffle (test)',
    });
  });

  it('prefers a supplied client id and refuses servers without DCR otherwise', async () => {
    as.options.dcr = false;
    const o = { redirectUri: 'https://box/cb', clientName: 'x' };
    await expect(planForMcpServer(as.mcpUrl, o, http)).rejects.toMatchObject({ code: 'client_id_required' });
    const plan = await planForMcpServer(as.mcpUrl, { ...o, supplied: { client_id: 'mine' } }, http);
    expect(plan.client).toEqual({ client_id: 'mine' });
    expect(as.clients.size).toBe(0);
  });

  it('rejects metadata whose issuer does not match', async () => {
    await expect(fetchAuthServerMetadata(`${as.base}/other`, http)).rejects.toThrow(OAuthError);
  });

  it('refuses a refresh the server revoked', async () => {
    as.options.refresh = false;
    await expect(
      refreshTokens(
        { tokenUrl: `${as.issuer}/token`, client: { client_id: 'c' }, tokenAuthMethod: 'none' },
        { access_token: 'a', token_type: 'Bearer', refresh_token: 'rt-x' },
        http,
      ),
    ).rejects.toMatchObject({ code: 'invalid_grant', status: 400 });
  });
});

describe('installing a remote MCP server with OAuth', () => {
  let h: Harness;
  let m: AppsModule;
  let as: MockAuthServer;

  beforeEach(async () => {
    h = harness();
    m = apps(h);
    as = await startMockAuthServer(notesTools);
  });
  afterEach(async () => {
    await m.close();
    await as.close();
    h.cleanup();
  });

  async function install(): Promise<string> {
    const s = await m.install({ source: as.mcpUrl, label: 'Notes' });
    const asking = (await m.installer.settled(s.id))!;
    expect(asking).toMatchObject({ status: 'awaiting_user', step_type: 'oauth' });
    const prompt = asking.prompt as { type: 'oauth'; authorize_url: string };
    const q = new URL(prompt.authorize_url).searchParams;
    expect(q.get('redirect_uri')).toBe('https://box.example.ts.net/api/oauth/callback');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('resource')).toBe(as.mcpUrl);
    expect(q.get('scope')).toBe('notes.read');
    const back = await as.approve(prompt.authorize_url);
    const r = await m.installer.oauthCallback(back);
    expect(r).toMatchObject({ ok: true, message: 'Signed in. You can close this window.' });
    const done = (await m.installer.settled(s.id))!;
    expect(done).toMatchObject({ status: 'done', error: null });
    return done.connection_id!;
  }

  it('discovers, authorizes with PKCE, indexes tools and calls them with the access token', async () => {
    const id = await install();
    const app = m.repo.app(`mcp.1.0.0.127.p${new URL(as.base).port}`)!;
    expect(app).toMatchObject({ source: 'remote_mcp', name: 'Notes' });
    expect(app.manifest.remote_mcp).toEqual({ url: as.mcpUrl, auth: 'oauth' });
    expect(as.grants).toEqual([
      { grant_type: 'authorization_code', resource: as.mcpUrl, client_id: [...as.clients.keys()][0] },
    ]);
    const conn = m.repo.connection(id)!;
    expect(conn).toMatchObject({ label: 'Notes', permission: 'default', status: 'ok' });
    const secrets = (await m.vault.get(conn.vault_ref!)) as unknown as StoredSecrets;
    expect(secrets.oauth).toMatchObject({ token_type: 'Bearer', issuer: as.issuer, scope: 'notes.read' });
    expect(secrets.oauth?.expires_at).toBe(h.clock.now() + 3600_000);
    expect(secrets.client?.registration).toMatchObject({ tokenUrl: `${as.issuer}/token`, resource: as.mcpUrl });

    const tools = m.repo.tools({ connectionId: id });
    expect(tools.map((t) => [t.qualified_name, t.annotations])).toEqual([
      [`p${new URL(as.base).port}.notes.pay`, { payment: true }],
      [`p${new URL(as.base).port}.notes.search`, { readOnlyHint: true }],
    ]);
    const search = tools.find((t) => t.name === 'search')!;
    expect(await m.callTool(search.qualified_name, { q: 'tax' }, toolCtx())).toEqual({
      content: 'found 2 notes for tax',
    });
    expect(as.rpc.every((r) => r.authorization === `Bearer ${secrets.oauth!.access_token}`)).toBe(true);
  });

  it('refreshes an expired access token before calling the server', async () => {
    const id = await install();
    const conn = m.repo.connection(id)!;
    const before = ((await m.vault.get(conn.vault_ref!)) as unknown as StoredSecrets).oauth!;
    await m.pool.close(id);
    h.clock.advance(3600_000);
    const search = m.repo.tools({ connectionId: id }).find((t) => t.name === 'search')!;
    expect((await m.callTool(search.qualified_name, { q: 'x' }, toolCtx())).isError).toBeUndefined();
    expect(as.grants.map((g) => g.grant_type)).toEqual(['authorization_code', 'refresh_token']);
    expect(as.grants[1]!.resource).toBe(as.mcpUrl);
    const after = ((await m.vault.get(conn.vault_ref!)) as unknown as StoredSecrets).oauth!;
    expect(after.access_token).not.toBe(before.access_token);
    expect(after.refresh_token).not.toBe(before.refresh_token);
    expect(as.rpc.at(-1)!.authorization).toBe(`Bearer ${after.access_token}`);
  });

  it('three rejected calls set needs_auth with a sign-in card, an event and a push; reconnect restores it', async () => {
    const id = await install();
    const search = m.repo.tools({ connectionId: id }).find((t) => t.name === 'search')!;
    // The server revokes everything and refuses refreshes.
    as.accessTokens.clear();
    as.options.refresh = false;
    for (let i = 0; i < 2; i++) {
      const r = await m.callTool(search.qualified_name, { q: 'x' }, toolCtx());
      expect(r).toMatchObject({ isError: true, content: expect.stringContaining('rejected our credentials') });
      expect(m.repo.connection(id)!.status).toBe('ok');
    }
    expect(h.notifications).toEqual([]);
    await m.callTool(search.qualified_name, { q: 'x' }, toolCtx());
    const conn = m.repo.connection(id)!;
    expect(conn).toMatchObject({ status: 'needs_auth', consecutive_auth_failures: 3 });
    const card = h.cards.active().find((c) => c.dedupe_key === signInCardKey(id))!;
    expect(card).toMatchObject({ kind: 'action', title: 'Sign in to Notes again', connection_id: id });
    // A5: the card and the push open Settings → Apps (a route the PWA has) focused on the app,
    // starting the reconnect flow of this connection.
    const reconnectHref = `/settings/apps?id=${encodeURIComponent(conn.app_id)}&reconnect=${id}`;
    expect(appSettingsPath(conn.app_id, id)).toBe(reconnectHref);
    expect(card.actions[0]).toMatchObject({ type: 'navigate', href: reconnectHref });
    expect(h.notifications).toEqual([
      expect.objectContaining({
        title: 'Notes needs you to sign in',
        urgency: 'high',
        tag: signInCardKey(id),
        link: reconnectHref,
      }),
    ]);
    expect(h.events.filter((e) => e.type === 'app.needs_auth')).toHaveLength(1);
    // Further calls fail fast without contacting the server.
    const calls = as.rpc.length;
    expect(await m.callTool(search.qualified_name, { q: 'x' }, toolCtx())).toMatchObject({
      isError: true,
      content: expect.stringContaining('needs the user to sign in again'),
    });
    expect(as.rpc.length).toBe(calls);

    // Reconnect: a fresh authorization clears the card and the counter.
    as.options.refresh = true;
    const s = await m.installer.reconnect(id);
    const asking = (await m.installer.settled(s.id))!;
    expect(asking.prompt?.type).toBe('oauth');
    const back = await as.approve((asking.prompt as { authorize_url: string }).authorize_url);
    expect((await m.installer.oauthCallback(back)).ok).toBe(true);
    expect((await m.installer.settled(s.id))!.status).toBe('done');
    expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 0 });
    // Clients hear that the connection works again, once.
    expect(h.events.filter((e) => e.type === 'app.reconnected').map((e) => e.payload)).toEqual([
      { app_id: m.repo.connection(id)!.app_id, connection_id: id },
    ]);
    expect(h.cards.active()).toEqual([]);
    expect((await m.callTool(search.qualified_name, { q: 'x' }, toolCtx())).isError).toBeUndefined();
  });

  it('fails the session when the authorization response comes from another issuer', async () => {
    as.options.iss = 'wrong';
    const s = await m.install({ source: as.mcpUrl });
    const asking = (await m.installer.settled(s.id))!;
    const back = await as.approve((asking.prompt as { authorize_url: string }).authorize_url);
    const r = await m.installer.oauthCallback(back);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/came from https:\/\/evil.example/);
    expect(m.apps()).toEqual([]);
    expect(as.grants).toEqual([]);
    // The state is single use.
    expect((await m.installer.oauthCallback(back)).message).toMatch(/expired or was already used/);
  });

  it('asks for a client id when the server offers no dynamic registration', async () => {
    as.options.dcr = false;
    const s = await m.install({ source: as.mcpUrl });
    const asking = (await m.installer.settled(s.id))!;
    expect(asking.prompt).toMatchObject({ type: 'form', fields: [{ id: 'client_id' }, { id: 'client_secret' }] });
    as.clients.set('manual-client', { redirect_uris: ['https://box.example.ts.net/api/oauth/callback'] });
    await m.installer.answer(s.id, { client_id: 'manual-client' });
    const next = (await m.installer.settled(s.id))!;
    expect(next.prompt?.type).toBe('oauth');
    const url = new URL((next.prompt as { authorize_url: string }).authorize_url);
    expect(url.searchParams.get('client_id')).toBe('manual-client');
  });

  it('installs an unauthenticated remote server without steps', async () => {
    const { startMockMcp } = await import('./mock-servers.js');
    const open = await startMockMcp([{ name: 'echo', call: (a) => JSON.stringify(a) }]);
    try {
      const s = await m.install({ source: open.url });
      const done = (await m.installer.settled(s.id))!;
      expect(done).toMatchObject({ status: 'done', step_count: 0 });
      const tool = m.repo.tools({ connectionId: done.connection_id! })[0]!;
      expect(await m.callTool(tool.qualified_name, { a: 1 }, toolCtx())).toEqual({ content: '{"a":1}' });
      expect(open.log.every((l) => l.authorization === undefined)).toBe(true);
    } finally {
      await open.close();
    }
  });
});
