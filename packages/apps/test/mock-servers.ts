import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// Mock servers for tests: a minimal MCP server (streamable HTTP, JSON responses) and an OAuth 2.1
// authorization server with PKCE, DCR, RFC 9728 protected-resource metadata, RFC 8414 metadata,
// RFC 9207 `iss`, RFC 8707 resource indicators and refresh tokens.

export interface MockTool {
  name: string;
  description?: string;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
  call(args: Record<string, unknown>): unknown;
}

export interface RpcLog {
  method: string;
  authorization: string | undefined;
}

/** Handle one MCP JSON-RPC message (no auth). */
export function mcpRpc(msg: Record<string, unknown>, tools: MockTool[], name = 'mock'): unknown {
  const id = msg.id;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  if (id === undefined) return undefined;
  switch (msg.method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params.protocolVersion as string) ?? '2025-11-25',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version: '1.0.0' },
        },
      };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description ?? t.name,
            inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
            ...(t.annotations ? { annotations: t.annotations } : {}),
            ...(t._meta ? { _meta: t._meta } : {}),
          })),
        },
      };
    case 'tools/call': {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${String(params.name)}` } };
      const out = tool.call((params.arguments ?? {}) as Record<string, unknown>);
      return {
        jsonrpc: '2.0',
        id,
        result:
          typeof out === 'string'
            ? { content: [{ type: 'text', text: out }] }
            : (out as Record<string, unknown> & { content: unknown[] }),
      };
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${String(msg.method)}` } };
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    ...headers,
  });
  res.end(data);
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

/** An MCP server, optionally requiring a fixed bearer token. */
export async function startMockMcp(
  tools: MockTool[],
  o: { token?: string; path?: string } = {},
): Promise<{ url: string; log: RpcLog[]; close(): Promise<void>; setDown(down: boolean): void }> {
  const log: RpcLog[] = [];
  const path = o.path ?? '/mcp';
  let down = false;
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    if (down) {
      req.socket.destroy();
      return;
    }
    if (new URL(req.url ?? '/', 'http://x').pathname !== path) return send(res, 404, { error: 'not found' });
    if (o.token && req.headers.authorization !== `Bearer ${o.token}`) {
      return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
    }
    if (req.method !== 'POST') return send(res, 405, undefined, { allow: 'POST' });
    const msg = JSON.parse(body.toString()) as Record<string, unknown>;
    log.push({ method: String(msg.method), authorization: req.headers.authorization });
    const out = mcpRpc(msg, tools);
    if (out === undefined) return send(res, 202);
    send(res, 200, out);
  });
  const base = await listen(server);
  return {
    url: `${base}${path}`,
    log,
    close: () => closeServer(server),
    setDown(d) {
      down = d;
    },
  };
}

export interface MockAuthServer {
  /** Base URL; the issuer is `${base}/as` and the MCP resource `${base}/mcp`. */
  base: string;
  issuer: string;
  mcpUrl: string;
  clients: Map<string, { redirect_uris: string[]; client_name?: string }>;
  /** Valid access tokens. */
  accessTokens: Set<string>;
  grants: { grant_type: string; resource?: string | undefined; client_id?: string | undefined }[];
  rpc: RpcLog[];
  /** Change behaviour: omit `iss`, send a wrong one, reject refresh, … */
  options: {
    iss: 'correct' | 'missing' | 'wrong';
    refresh: boolean;
    dcr: boolean;
    expiresIn: number;
  };
  /** Simulate the user approving the authorize URL in a browser; returns the redirect's query. */
  approve(authorizeUrl: string): Promise<{ code?: string; state: string; iss?: string; error?: string }>;
  close(): Promise<void>;
}

/** An OAuth-protected MCP server with its own authorization server (MCP authorization spec 2025-11-25). */
export async function startMockAuthServer(tools: MockTool[]): Promise<MockAuthServer> {
  const clients: MockAuthServer['clients'] = new Map();
  const codes = new Map<
    string,
    { client_id: string; redirect_uri: string; challenge: string; resource?: string; scope?: string }
  >();
  const refreshTokens = new Map<string, { client_id: string; resource?: string }>();
  const accessTokens = new Set<string>();
  const grants: MockAuthServer['grants'] = [];
  const rpc: RpcLog[] = [];
  const options: MockAuthServer['options'] = { iss: 'correct', refresh: true, dcr: true, expiresIn: 3600 };
  let base = '';
  const issuer = () => `${base}/as`;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', base || 'http://x');
    const body = await readBody(req);
    const p = url.pathname;

    // --- protected resource (the MCP server) ---
    if (p === '/mcp') {
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!accessTokens.has(token)) {
        return send(
          res,
          401,
          { error: 'invalid_token' },
          {
            'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="notes.read"`,
          },
        );
      }
      if (req.method !== 'POST') return send(res, 405, undefined, { allow: 'POST' });
      const msg = JSON.parse(body.toString()) as Record<string, unknown>;
      rpc.push({ method: String(msg.method), authorization: req.headers.authorization });
      const out = mcpRpc(msg, tools, 'notes');
      return out === undefined ? send(res, 202) : send(res, 200, out);
    }
    if (p === '/.well-known/oauth-protected-resource/mcp') {
      return send(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [issuer()],
        scopes_supported: ['notes.read', 'notes.write'],
      });
    }

    // --- authorization server ---
    if (p === '/.well-known/oauth-authorization-server/as') {
      return send(res, 200, {
        issuer: issuer(),
        authorization_endpoint: `${issuer()}/authorize`,
        token_endpoint: `${issuer()}/token`,
        ...(options.dcr ? { registration_endpoint: `${issuer()}/register` } : {}),
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: options.iss !== 'missing',
        grant_types_supported: ['authorization_code', 'refresh_token'],
      });
    }
    if (p === '/as/register' && req.method === 'POST') {
      const reg = JSON.parse(body.toString()) as { redirect_uris?: string[]; client_name?: string };
      if (!reg.redirect_uris?.length) return send(res, 400, { error: 'invalid_redirect_uri' });
      const client_id = `client-${randomBytes(6).toString('hex')}`;
      clients.set(client_id, {
        redirect_uris: reg.redirect_uris,
        ...(reg.client_name ? { client_name: reg.client_name } : {}),
      });
      return send(res, 201, { client_id, ...reg, token_endpoint_auth_method: 'none' });
    }
    if (p === '/as/token' && req.method === 'POST') {
      const form = new URLSearchParams(body.toString());
      const grant = form.get('grant_type') ?? '';
      const client_id = form.get('client_id') ?? undefined;
      grants.push({ grant_type: grant, resource: form.get('resource') ?? undefined, client_id });
      const issue = (cid: string, resource?: string) => {
        const access = `at-${randomBytes(8).toString('hex')}`;
        const refresh = `rt-${randomBytes(8).toString('hex')}`;
        accessTokens.add(access);
        refreshTokens.set(refresh, { client_id: cid, ...(resource ? { resource } : {}) });
        return send(res, 200, {
          access_token: access,
          token_type: 'Bearer',
          expires_in: options.expiresIn,
          refresh_token: refresh,
          scope: 'notes.read',
        });
      };
      if (grant === 'authorization_code') {
        const c = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        if (!c) return send(res, 400, { error: 'invalid_grant', error_description: 'unknown code' });
        if (c.client_id !== client_id) return send(res, 400, { error: 'invalid_client' });
        if (c.redirect_uri !== form.get('redirect_uri')) return send(res, 400, { error: 'invalid_grant' });
        const verifier = form.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (challenge !== c.challenge) {
          return send(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
        }
        if (c.resource && form.get('resource') !== c.resource) return send(res, 400, { error: 'invalid_target' });
        return issue(c.client_id, c.resource);
      }
      if (grant === 'refresh_token') {
        const r = refreshTokens.get(form.get('refresh_token') ?? '');
        if (!options.refresh || !r) return send(res, 400, { error: 'invalid_grant', error_description: 'revoked' });
        refreshTokens.delete(form.get('refresh_token')!);
        return issue(r.client_id, r.resource);
      }
      return send(res, 400, { error: 'unsupported_grant_type' });
    }
    if (p === '/as/authorize') {
      // Reached by approve(); a real AS would show a consent page first.
      const q = url.searchParams;
      const client = clients.get(q.get('client_id') ?? '');
      const redirect = q.get('redirect_uri') ?? '';
      if (!client?.redirect_uris.includes(redirect)) return send(res, 400, { error: 'invalid_client' });
      if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) {
        return send(res, 400, { error: 'invalid_request', error_description: 'PKCE S256 required' });
      }
      const code = `code-${randomBytes(8).toString('hex')}`;
      codes.set(code, {
        client_id: q.get('client_id')!,
        redirect_uri: redirect,
        challenge: q.get('code_challenge')!,
        ...(q.get('resource') ? { resource: q.get('resource')! } : {}),
        ...(q.get('scope') ? { scope: q.get('scope')! } : {}),
      });
      const back = new URL(redirect);
      back.searchParams.set('code', code);
      back.searchParams.set('state', q.get('state') ?? '');
      if (options.iss === 'correct') back.searchParams.set('iss', issuer());
      if (options.iss === 'wrong') back.searchParams.set('iss', 'https://evil.example');
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    send(res, 404, { error: 'not_found' });
  });
  base = await listen(server);
  return {
    base,
    issuer: issuer(),
    mcpUrl: `${base}/mcp`,
    clients,
    accessTokens,
    grants,
    rpc,
    options,
    async approve(authorizeUrl) {
      const res = await fetch(authorizeUrl, { redirect: 'manual' });
      if (res.status !== 302) throw new Error(`authorize answered ${res.status}: ${await res.text()}`);
      const q = new URL(res.headers.get('location')!).searchParams;
      return {
        state: q.get('state') ?? '',
        ...(q.get('code') ? { code: q.get('code')! } : {}),
        ...(q.get('iss') ? { iss: q.get('iss')! } : {}),
        ...(q.get('error') ? { error: q.get('error')! } : {}),
      };
    },
    close: () => closeServer(server),
  };
}
