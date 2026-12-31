import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import {
  type AgentApi,
  BUILTIN_TOOL_ARGS,
  type CallToolResult,
  type Card,
  type CardStore,
  type Logger,
  MCP_SERVER_TOOLS,
  type Node,
  THREAD_IDS,
} from '@opentruffle/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthEnv } from './auth/index.js';
import { DEFAULT_JSON_MAX_BYTES, errorResponse, parseRequestOrigin, readBodyBytes } from './http-util.js';

export interface McpDeps {
  agent: Pick<AgentApi, 'send' | 'waitRun' | 'callTool'>;
  /** Paged thread history (the agent's NodeStore). */
  history: (threadId: number, o: { before?: number; limit?: number }) => { nodes: Node[]; hasMore: boolean };
  cards: () => CardStore | undefined;
  version: string;
  log: Logger;
  /** Longest a `convo_send` waits for the reply (default 120 s). */
  maxWaitMs?: number;
  /** Additional trusted browser origins (e.g. `public_url`, LAN URL, Vite dev server). */
  trustedOrigins?: () => string[];
  /** Additional allowed box hostnames for DNS-rebinding defense (e.g. LAN mDNS hostname). */
  allowedHosts?: () => string[];
}

type ToolOut = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const text = (t: string, data?: unknown, isError = false): ToolOut => ({
  content: [{ type: 'text', text: t }],
  ...(data && typeof data === 'object' && !Array.isArray(data)
    ? { structuredContent: data as Record<string, unknown> }
    : {}),
  ...(isError ? { isError: true } : {}),
});

/** A built-in tool result (or a parked approval) as an MCP tool result. */
function fromCallTool(r: CallToolResult): ToolOut {
  if ('approval' in r) {
    return text(`Waiting for approval in the app (${r.approval.id}).`, {
      approval_id: r.approval.id,
      state: r.approval.state,
    });
  }
  return text(r.content, r.data, r.isError === true);
}

const nodeLine = (n: Node) => ({
  id: n.id,
  role: n.role,
  kind: n.kind,
  content: n.content,
  status: n.status,
  created_at: n.created_at,
});

const cardLine = (c: Card) => ({
  id: c.id,
  kind: c.kind,
  title: c.title,
  body: c.body,
  priority: c.priority,
  score: c.score,
});

/** Build the MCP server with the six tools of §3.4 (one fresh instance per stateless request). */
export function buildMcpServer(d: McpDeps): McpServer {
  const server = new McpServer({ name: 'opentruffle', version: d.version });
  const ctx = (tool: string) => ({
    runId: `mcp:${tool}:${randomUUID()}`,
    threadId: THREAD_IDS.main,
    trigger: 'api' as const,
  });
  const maxWait = d.maxWaitMs ?? 120_000;

  server.registerTool(
    'convo_send',
    {
      title: 'Send a message',
      description:
        'Send a message to the assistant (Main conversation by default) and wait for its reply. Returns the reply text and the run status.',
      inputSchema: z.object({
        text: z.string().min(1).describe('The message.'),
        thread_id: z.number().int().optional().describe('Thread to post in (default 0, Main).'),
        wait: z.boolean().optional().describe('Wait for the reply (default true).'),
        timeout_s: z
          .number()
          .int()
          .min(1)
          .max(120)
          .optional()
          .describe('How long to wait in seconds (default 60, max 120).'),
      }),
    },
    async (args, extra) => {
      const threadId = args.thread_id ?? THREAD_IDS.main;
      const { nodeId, runId } = await d.agent.send(
        threadId,
        { text: args.text },
        { origin: { kind: 'mcp', actor_id: 'mcp' } },
      );
      if (args.wait === false)
        return text(`Sent (run ${runId}).`, { node_id: nodeId, run_id: runId, status: 'queued' });
      try {
        const signals = [extra?.mcpReq?.signal, extra?.http?.req?.signal].filter(
          (s): s is AbortSignal => s !== undefined,
        );
        const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
        const out = await d.agent.waitRun(runId, {
          timeoutMs: Math.min(maxWait, (args.timeout_s ?? 60) * 1000),
          ...(signal ? { signal } : {}),
        });
        const status = out.run.status;
        return text(
          out.finalText ?? `(no reply; run ${status})`,
          { node_id: nodeId, run_id: runId, status },
          status === 'error',
        );
      } catch {
        return text(`Still working (run ${runId}); check convo_history later.`, {
          node_id: nodeId,
          run_id: runId,
          status: 'running',
        });
      }
    },
  );

  server.registerTool(
    'convo_history',
    {
      title: 'Read conversation history',
      description: 'Recent messages of a thread (Main by default), newest last. Page back with `before`.',
      inputSchema: z.object({
        thread_id: z.number().int().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        before: z.number().int().optional().describe('Only nodes with an id below this.'),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const page = d.history(args.thread_id ?? THREAD_IDS.main, {
        limit: args.limit ?? 20,
        ...(args.before !== undefined ? { before: args.before } : {}),
      });
      const nodes = page.nodes.filter((n) => n.kind === 'message').map(nodeLine);
      const lines = nodes.map((n) => `[${n.id}] ${n.role}: ${n.content}`).join('\n');
      return text(lines || '(no messages)', { nodes, has_more: page.hasMore });
    },
  );

  server.registerTool(
    'memory_search',
    {
      title: 'Search memory',
      description: "Search the assistant's long-term memory.",
      inputSchema: BUILTIN_TOOL_ARGS.memory_search,
      annotations: { readOnlyHint: true },
    },
    async (args) => fromCallTool(await d.agent.callTool('memory_search', args, ctx('memory_search'))),
  );

  server.registerTool(
    'memory_write',
    {
      title: 'Remember something',
      description: "Store a fact in the assistant's long-term memory.",
      inputSchema: BUILTIN_TOOL_ARGS.memory_write,
    },
    async (args) => fromCallTool(await d.agent.callTool('memory_write', args, ctx('memory_write'))),
  );

  server.registerTool(
    'home_cards',
    {
      title: 'Home cards',
      description: 'The cards currently on Home, highest ranked first.',
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const cards = (d.cards()?.active() ?? []).slice(0, args.limit ?? 20).map(cardLine);
      const lines = cards.map((c) => `- ${c.title}${c.body ? `: ${c.body}` : ''}`).join('\n');
      return text(lines || '(Home is empty)', { cards });
    },
  );

  server.registerTool(
    'schedule_create',
    {
      title: 'Create a schedule',
      description: 'Create a recurring or one-off automation (cron / every / at) that runs a prompt or tool.',
      inputSchema: BUILTIN_TOOL_ARGS.schedule_create,
    },
    async (args) => fromCallTool(await d.agent.callTool('schedule_create', args, ctx('schedule_create'))),
  );

  return server;
}

/** The registered tool names (asserted against MCP_SERVER_TOOLS in tests). */
export const MCP_TOOL_NAMES: readonly string[] = MCP_SERVER_TOOLS;

/** Whether `hostname` is an allowed box/local host for browser-origin MCP requests (DNS-rebinding defense). */
function isAllowedMcpHost(hostname: string, extraHosts: readonly string[]): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost')) return true;
  if (h.endsWith('.local') || h.endsWith('.ts.net')) return true;
  if (isIP(h) !== 0) {
    // Allow RFC1918 / loopback / Tailscale CGNAT / ULA IP literals (box accessed by LAN/tailnet IP).
    if (
      h.startsWith('127.') ||
      h.startsWith('10.') ||
      h.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) ||
      h.startsWith('fc') ||
      h.startsWith('fd')
    ) {
      return true;
    }
  }
  return extraHosts.some((allowed) => allowed.toLowerCase().replace(/^\[|\]$/g, '') === h);
}

/**
 * `/mcp`: streamable HTTP, stateless (§3.4, API key scope `mcp`; the auth middleware runs first).
 * Browser origins other than the box's own allowed hosts are refused (DNS rebinding), and
 * legacy JSON-RPC batch arrays are rejected.
 */
export function mcpRoutes(d: McpDeps): { app: Hono<AuthEnv>; close(): Promise<void> } {
  const handler = createMcpHandler(() => buildMcpServer(d), {
    legacy: 'stateless',
    onerror: (err) => d.log.debug('mcp request rejected', { err: err.message }),
  });
  const app = new Hono<AuthEnv>();
  app.all('/mcp', async (c) => {
    const reqOrigin = parseRequestOrigin(c);
    if (!reqOrigin) return errorResponse(400, 'invalid_host', 'invalid Host header');
    const trusted = d.trustedOrigins?.() ?? [];
    const allowedHosts = [
      ...(d.allowedHosts?.() ?? []),
      ...trusted.flatMap((t) => {
        try {
          return [new URL(t).hostname];
        } catch {
          return [];
        }
      }),
    ];
    const origin = c.req.header('origin');
    if (origin) {
      let parsed: URL;
      try {
        parsed = new URL(origin);
      } catch {
        return errorResponse(403, 'bad_origin', 'cross-origin MCP request refused');
      }
      const matchesTrusted = trusted.some((t) => {
        try {
          return new URL(t).origin === parsed.origin;
        } catch {
          return t.replace(/\/+$/, '') === parsed.origin;
        }
      });
      const matchesSelf = parsed.origin === reqOrigin.origin && isAllowedMcpHost(parsed.hostname, allowedHosts);
      if (!matchesTrusted && !matchesSelf) {
        return errorResponse(403, 'bad_origin', 'cross-origin MCP request refused');
      }
    } else {
      const site = c.req.header('sec-fetch-site');
      if (site && site !== 'same-origin' && site !== 'none') {
        return errorResponse(403, 'bad_origin', 'cross-origin MCP request refused');
      }
    }
    if (c.req.method === 'POST') {
      const bytes = await readBodyBytes(c.req.raw, DEFAULT_JSON_MAX_BYTES);
      // Reject legacy JSON-RPC batch arrays so one HTTP request cannot fan out unbounded calls.
      let firstNonWs: number | undefined;
      for (const b of bytes) {
        if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
          firstNonWs = b;
          break;
        }
      }
      if (firstNonWs === 0x5b /* '[' */) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'JSON-RPC batch requests are not supported' },
          }),
          { status: 400, headers: { 'content-type': 'application/json; charset=utf-8' } },
        );
      }
      const headers = new Headers(c.req.raw.headers);
      headers.delete('transfer-encoding');
      headers.set('content-length', String(bytes.byteLength));
      const req = new Request(c.req.raw.url, {
        method: c.req.method,
        headers,
        body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
        signal: c.req.raw.signal,
      });
      return handler.fetch(req);
    }
    return handler.fetch(c.req.raw);
  });
  return { app, close: () => handler.close() };
}
