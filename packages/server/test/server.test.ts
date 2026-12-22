import { statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { THREAD_IDS } from '@opentruffle/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MCP_TOOL_NAMES } from '../src/mcp.js';
import { type Booted, boot, Client, PASSPHRASE } from './helpers.js';

/** HTTP over the control socket, the way install.sh talks to core. */
function control(socketPath: string, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = httpRequest(
      { socketPath, method, path, headers: body !== undefined ? { 'content-type': 'application/json' } : {} },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => {
          text += d;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

interface RpcResult {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** One JSON-RPC call over MCP Streamable HTTP (stateless server; JSON or SSE answer). */
async function mcp(
  url: string,
  key: string | null,
  method: string,
  params: Record<string, unknown>,
  extra: Record<string, string> = {},
): Promise<{ status: number; rpc: RpcResult | null }> {
  const res = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...extra,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  if (!res.ok) return { status: res.status, rpc: null };
  const json = res.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6))
        .join('')
    : text;
  return { status: res.status, rpc: JSON.parse(json) as RpcResult };
}

const toolText = (r: RpcResult | null) =>
  ((r?.result?.content as { type: string; text: string }[] | undefined) ?? []).map((c) => c.text).join('\n');

describe('server over HTTP: auth flows, keys, shortcuts, MCP, control socket', { timeout: 60_000 }, () => {
  let b: Booted;
  let owner: Client;
  let codes: string[];

  beforeAll(async () => {
    b = await boot({
      scenarios: [
        {
          name: 'srv-shortcut',
          priority: 50,
          match: { last_user_regex: 'siri question' },
          steps: [{ text: '**Sure.** The [weather](https://example.com) is *fine*.' }],
        },
        {
          name: 'srv-mcp',
          priority: 50,
          match: { last_user_regex: 'mcp hello' },
          steps: [{ text: 'Hi from Main.' }],
        },
      ],
    });
    owner = new Client(b.url);
  }, 60_000);

  afterAll(async () => {
    await b?.close();
  });

  it('sets up once, signs out and back in, and recovers with a one-time code', async () => {
    expect((await owner.req('GET', '/api/auth/status')).body).toEqual({
      setup_complete: false,
      authenticated: false,
      device_id: null,
    });
    const setup = await owner.req<{ recovery_codes: string[]; session: { device_id: string } }>(
      'POST',
      '/api/auth/setup',
      { passphrase: PASSPHRASE, device_name: 'Owner phone', user_name: 'Sam', timezone: 'Europe/Rome' },
    );
    expect(setup.status).toBe(201);
    expect(setup.headers.get('set-cookie')).toMatch(/^ot_session=.+; Path=\/; HttpOnly; SameSite=Lax/);
    codes = setup.body.recovery_codes;
    expect(codes).toHaveLength(10);
    expect((await owner.req('GET', '/api/settings')).body).toMatchObject({ user_name: 'Sam', timezone: 'Europe/Rome' });
    expect((await owner.req('POST', '/api/auth/setup', { passphrase: PASSPHRASE, device_name: 'Again' })).status).toBe(
      409,
    );

    const stranger = new Client(b.url);
    expect((await stranger.req('POST', '/api/auth/login', { passphrase: 'wrong passphrase!' })).status).toBe(401);
    expect((await stranger.req('GET', '/api/system/status')).status).toBe(401);
    expect((await stranger.req('POST', '/api/auth/login', { passphrase: PASSPHRASE })).status).toBe(200);
    expect((await stranger.req('GET', '/api/devices')).status).toBe(200);
    expect((await stranger.req('POST', '/api/auth/logout')).status).toBe(200);
    expect(stranger.cookie).toBe('');
    expect((await stranger.req('GET', '/api/devices')).status).toBe(401);

    // Recovery: a fresh client with only a code sets a new passphrase and signs everyone else out.
    const lost = new Client(b.url);
    const rec = await lost.req<{ recovery_codes: string[] }>('POST', '/api/auth/recovery', {
      code: codes[0],
      new_passphrase: 'a brand new passphrase',
    });
    expect(rec.status).toBe(200);
    expect(rec.body.recovery_codes).toHaveLength(10);
    expect((await owner.req('GET', '/api/devices')).status).toBe(401);
    expect(
      (await new Client(b.url).req('POST', '/api/auth/recovery', { code: codes[0], new_passphrase: 'another one!!' }))
        .status,
    ).toBe(401);
    expect((await owner.req('POST', '/api/auth/login', { passphrase: PASSPHRASE })).status).toBe(401);
    expect((await owner.req('POST', '/api/auth/login', { passphrase: 'a brand new passphrase' })).status).toBe(200);

    expect(
      (await owner.req('POST', '/api/auth/passphrase', { current: 'not the passphrase', new: 'whatever else' })).status,
    ).toBe(403);
  });

  it('refuses cross-origin cookie writes', async () => {
    const evil = new Client(b.url, { origin: 'https://evil.example' });
    evil.cookie = owner.cookie;
    const res = await evil.req('POST', '/api/system/backup');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: 'bad_origin' } });
  });

  it('scopes API keys: shortcuts answer in plain text, and keys never mint keys', async () => {
    const made = await owner.req<{ key: string; id: string }>('POST', '/api/api-keys', {
      label: 'Siri',
      scopes: ['shortcuts'],
    });
    expect(made.status).toBe(201);
    const siri = new Client(b.url, { bearer: made.body.key, origin: null });
    const ask = await siri.req<{ text: string }>('POST', '/api/shortcuts/ask', { text: 'siri question' });
    expect(ask.status).toBe(200);
    expect(ask.body.text).toBe('Sure. The weather is fine.');
    expect((await siri.req<{ text: string }>('GET', '/api/shortcuts/summary')).body.text).toEqual(expect.any(String));
    expect((await siri.req('GET', '/api/system/status')).status).toBe(403);

    const api = await owner.req<{ key: string }>('POST', '/api/api-keys', { label: 'ot', scopes: ['api'] });
    const cli = new Client(b.url, { bearer: api.body.key, origin: null });
    expect((await cli.req('GET', '/api/system/status')).status).toBe(200);
    expect((await cli.req('POST', '/api/api-keys', { label: 'more', scopes: ['admin'] })).status).toBe(403);
    expect((await cli.req('PUT', '/api/secrets/brave_api_key', { value: 'x' })).status).toBe(403);

    expect((await owner.req('DELETE', `/api/api-keys/${made.body.id}`)).status).toBe(200);
    expect((await siri.req('GET', '/api/shortcuts/summary')).status).toBe(401);
  });

  it('serves MCP tools to an mcp-scoped key', async () => {
    const made = await owner.req<{ key: string }>('POST', '/api/api-keys', { label: 'Claude', scopes: ['mcp'] });
    const key = made.body.key;
    expect((await mcp(b.url, null, 'tools/list', {})).status).toBe(401);
    expect((await mcp(b.url, key, 'tools/list', {}, { origin: 'https://evil.example' })).status).toBe(403);

    const init = await mcp(b.url, key, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '1.0.0' },
    });
    expect(init.rpc?.result?.serverInfo).toMatchObject({ name: 'opentruffle' });

    const list = await mcp(b.url, key, 'tools/list', {});
    const names = ((list.rpc?.result?.tools as { name: string }[]) ?? []).map((t) => t.name).sort();
    expect(names).toEqual([...MCP_TOOL_NAMES].sort());

    const wrote = await mcp(b.url, key, 'tools/call', {
      name: 'memory_write',
      arguments: { text: 'The owner keeps bees on the roof.' },
    });
    expect(wrote.rpc?.result?.isError).not.toBe(true);
    const found = await mcp(b.url, key, 'tools/call', { name: 'memory_search', arguments: { query: 'bees roof' } });
    expect(toolText(found.rpc)).toContain('bees');

    const sent = await mcp(b.url, key, 'tools/call', { name: 'convo_send', arguments: { text: 'mcp hello' } });
    expect(toolText(sent.rpc)).toBe('Hi from Main.');
    const history = await mcp(b.url, key, 'tools/call', {
      name: 'convo_history',
      arguments: { thread_id: THREAD_IDS.main, limit: 10 },
    });
    expect(toolText(history.rpc)).toContain('mcp hello');
  });

  it('lets the service owner run and observe Dream without resetting idleness or exposing other routes', async () => {
    const sock = b.ot.server.controlSocket!;
    const { dream } = b.ot.core;
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    const idle = dream.status().idle_since;
    expect((await control(sock, 'GET', '/api/dreams')).body).toMatchObject({ status: { idle_since: idle } });
    expect(dream.status().idle_since).toBe(idle);
    for (const path of ['/api/dreams/settings', '/api/dreams/pending-lessons', '/api/threads']) {
      expect((await control(sock, 'GET', path)).status).toBe(404);
    }
    expect((await control(sock, 'POST', '/api/adapters/reset')).status).toBe(404);
    expect((await fetch(`${b.url}/api/dreams/run-now`, { method: 'POST' })).status).toBe(401);
    expect((await control(sock, 'POST', '/api/dreams/doctor', { steps: 0 })).status).toBe(400);
    await dream.orchestrator.exclusive('testing', async () => {
      expect((await control(sock, 'POST', '/api/dreams/run-now')).status).toBe(409);
      expect((await control(sock, 'POST', '/api/dreams/doctor', { steps: 5 })).status).toBe(409);
    });
    expect((await control(sock, 'POST', '/api/dreams/run-now')).status).toBe(202);
    await dream.whenIdle();
    const nights = (await control(sock, 'GET', '/api/dreams')).body.dreams;
    expect(nights).toMatchObject([{ status: 'skipped' }]);
    expect((await control(sock, 'POST', '/api/dreams/wake')).status).toBe(202);
  });

  it('answers the installer over the control socket', async () => {
    const sock = b.ot.server.controlSocket!;
    const status = await control(sock, 'GET', '/status');
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ profile: 'standard', airgap: false });

    const on = await control(sock, 'POST', '/airgap', { on: true, sync_only: true });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ on: true });
    expect(b.ot.core.settings.get('airgap')).toBe(true);
    expect((await owner.req('GET', '/api/settings')).body).toMatchObject({ airgap: true });
    await control(sock, 'POST', '/airgap', { on: false, sync_only: true });
    expect(b.ot.core.settings.get('airgap')).toBe(false);

    const switched = await control(sock, 'POST', '/profile', { profile: 'turbo' });
    expect(switched).toEqual({ status: 200, body: { profile: 'turbo' } });
    expect(b.supervisor.applied).toEqual(['turbo']);
    expect((await control(sock, 'POST', '/profile', { profile: 'nope' })).status).toBe(400);
    expect((await control(sock, 'POST', '/tls/reload')).body).toEqual({ reloaded: false });
    expect((await control(sock, 'GET', '/nope')).status).toBe(404);
  });
});
