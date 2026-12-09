import { CliError } from '../exit.js';
import { type ApiClient, apiError } from './client.js';
import { parseSse } from './sse.js';
import { readBody } from './transport.js';

/**
 * A small MCP client for the box's own MCP server (`/mcp`, streamable HTTP, scope `mcp`, §3.4),
 * used by `ot infer --mcp` and its `/mcp` command. Requests are JSON-RPC 2.0 POSTs; the server may
 * answer with a JSON body or an SSE stream, and may hand out an `Mcp-Session-Id` to echo back.
 */

export const MCP_PATH = '/mcp';
export const MCP_PROTOCOL_VERSION = '2025-06-18';

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpCallResult {
  content: { type: string; text?: string; [k: string]: unknown }[];
  isError?: boolean;
  structuredContent?: unknown;
}

export class McpError extends CliError {
  override name = 'McpError';
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`MCP error ${code}: ${message}`);
  }
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class McpClient {
  private nextId = 1;
  private sessionId: string | undefined;
  private initialized = false;

  constructor(
    private readonly client: ApiClient,
    private readonly clientVersion: string,
  ) {}

  private async post(body: unknown, signal?: AbortSignal): Promise<JsonRpcResponse | null> {
    const res = await this.client.open('POST', MCP_PATH, {
      json: body,
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      },
      ...(signal ? { signal } : {}),
      timeoutMs: 300_000,
    });
    const sid = res.headers['mcp-session-id'];
    if (typeof sid === 'string' && sid) this.sessionId = sid;
    if (res.status === 202) {
      res.body.resume();
      return null;
    }
    if (res.status < 200 || res.status >= 300) {
      const buf = await readBody(res.body).catch(() => Buffer.alloc(0));
      // A JSON-RPC error may come with a 4xx status.
      try {
        const j = JSON.parse(buf.toString('utf8')) as JsonRpcResponse;
        if (j?.jsonrpc === '2.0' && j.error) return j;
      } catch {
        // not JSON-RPC
      }
      throw apiError({ status: res.status, headers: res.headers, body: buf }, `POST ${MCP_PATH}`);
    }
    const type = String(res.headers['content-type'] ?? '');
    const id = (body as { id?: number }).id;
    if (type.includes('text/event-stream')) {
      try {
        for await (const frame of parseSse(res.body)) {
          if (!frame.data) continue;
          let msg: JsonRpcResponse;
          try {
            msg = JSON.parse(frame.data) as JsonRpcResponse;
          } catch {
            continue;
          }
          if (msg.id === id && ('result' in msg || 'error' in msg)) return msg;
        }
      } finally {
        res.body.destroy();
      }
      throw new CliError(`${MCP_PATH}: the stream ended without a response to request ${id}`);
    }
    const buf = await readBody(res.body);
    if (!buf.length) return null;
    try {
      return JSON.parse(buf.toString('utf8')) as JsonRpcResponse;
    } catch {
      throw new CliError(`${MCP_PATH}: response is not JSON-RPC`);
    }
  }

  private async rpc(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }, signal);
    if (!res) throw new CliError(`${MCP_PATH}: no response to ${method}`);
    if (res.error) throw new McpError(res.error.code, res.error.message, res.error.data);
    return res.result;
  }

  /** Initialize once (servers that are stateless accept it as a no-op). */
  async initialize(signal?: AbortSignal): Promise<void> {
    if (this.initialized) return;
    await this.rpc(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'ot-cli', version: this.clientVersion },
      },
      signal,
    );
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal).catch(() => null);
    this.initialized = true;
  }

  async listTools(signal?: AbortSignal): Promise<McpTool[]> {
    await this.initialize(signal);
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = (await this.rpc('tools/list', cursor ? { cursor } : {}, signal)) as {
        tools?: McpTool[];
        nextCursor?: string;
      };
      tools.push(...(r?.tools ?? []));
      if (!r?.nextCursor) break;
      cursor = r.nextCursor;
    }
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    await this.initialize(signal);
    const r = (await this.rpc('tools/call', { name, arguments: args }, signal)) as McpCallResult | undefined;
    return {
      content: r?.content ?? [],
      ...(r?.isError ? { isError: true } : {}),
      ...(r?.structuredContent !== undefined ? { structuredContent: r.structuredContent } : {}),
    };
  }
}

/** Flatten a tool result into the text handed back to the model. */
export function toolResultText(r: McpCallResult): string {
  const parts = r.content.map((c) => (c.type === 'text' && typeof c.text === 'string' ? c.text : JSON.stringify(c)));
  if (!parts.length && r.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent));
  const text = parts.join('\n');
  return r.isError ? `Error: ${text}` : text;
}
