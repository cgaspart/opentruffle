import { json, type Route } from './helpers.js';

// A minimal MCP server (streamable HTTP, JSON responses) answering through the fake fetch.

export interface FakeMcpTool {
  name: string;
  description?: string;
  annotations?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
  call(args: Record<string, unknown>): unknown;
}

export interface FakeMcp {
  route: Route;
  log: { method: string; authorization: string | undefined; params: unknown }[];
  tools: FakeMcpTool[];
  token: string | undefined;
}

export function fakeMcp(target: string, tools: FakeMcpTool[], o: { token?: string } = {}): FakeMcp {
  const state: FakeMcp = { route: () => undefined, log: [], tools, token: o.token };
  state.route = (req) => {
    if (`${req.url.host}${req.url.pathname}` !== target) return undefined;
    if (state.token && req.headers.authorization !== `Bearer ${state.token}`) {
      return json({ error: 'unauthorized' }, 401, { 'www-authenticate': 'Bearer' });
    }
    if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    const msg = JSON.parse(req.body ?? '{}') as { id?: number; method: string; params?: Record<string, unknown> };
    state.log.push({ method: msg.method, authorization: req.headers.authorization, params: msg.params });
    if (msg.id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) =>
      json({ jsonrpc: '2.0', id: msg.id, result }, 200, { 'mcp-session-id': 'sess-1' });
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-11-25',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'fake', version: '1.0.0' },
        });
      case 'tools/list':
        return reply({
          tools: state.tools.map((t) => ({
            name: t.name,
            description: t.description ?? t.name,
            inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
        });
      case 'tools/call': {
        const t = state.tools.find((x) => x.name === msg.params?.name);
        if (!t) {
          return json({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: `unknown tool ${String(msg.params?.name)}` },
          });
        }
        const out = t.call((msg.params?.arguments ?? {}) as Record<string, unknown>);
        return reply(typeof out === 'string' ? { content: [{ type: 'text', text: out }] } : out);
      }
      default:
        return json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
    }
  };
  return state;
}
