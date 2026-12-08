import { randomUUID } from 'node:crypto';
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
import { errorResponse, requestOrigin } from './http-util.js';

export interface McpDeps {
  agent: Pick<AgentApi, 'send' | 'waitRun' | 'callTool'>;
  /** Paged thread history (the agent's NodeStore). */
  history: (threadId: number, o: { before?: number; limit?: number }) => { nodes: Node[]; hasMore: boolean };
  cards: () => CardStore | undefined;
  version: string;
  log: Logger;
  /** Longest a `convo_send` waits for the reply (default 120 s). */
  maxWaitMs?: number;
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
        timeout_s: z.number().int().min(1).max(600).optional().describe('How long to wait (default 120).'),
      }),
    },
    async (args) => {
      const threadId = args.thread_id ?? THREAD_IDS.main;
      const { nodeId, runId } = await d.agent.send(threadId, { text: args.text });
      if (args.wait === false)
        return text(`Sent (run ${runId}).`, { node_id: nodeId, run_id: runId, status: 'queued' });
      try {
        const out = await d.agent.waitRun(runId, { timeoutMs: Math.min(maxWait, (args.timeout_s ?? 120) * 1000) });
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

/**
 * `/mcp`: streamable HTTP, stateless (§3.4, API key scope `mcp`; the auth middleware runs first).
 * Browser origins other than the box's own are refused (DNS rebinding).
 */
export function mcpRoutes(d: McpDeps): { app: Hono<AuthEnv>; close(): Promise<void> } {
  const handler = createMcpHandler(() => buildMcpServer(d), {
    legacy: 'stateless',
    onerror: (err) => d.log.debug('mcp request rejected', { err: err.message }),
  });
  const app = new Hono<AuthEnv>();
  app.all('/mcp', async (c) => {
    const origin = c.req.header('origin');
    if (origin && origin !== requestOrigin(c))
      return errorResponse(403, 'bad_origin', 'cross-origin MCP request refused');
    return handler.fetch(c.req.raw);
  });
  return { app, close: () => handler.close() };
}
