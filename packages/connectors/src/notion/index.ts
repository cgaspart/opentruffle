import type { BuiltinApp, ConnectionCtx } from '@opentruffle/shared';
import { DESTRUCTIVE, READ, ToolFailure, WRITE } from '../web/kit.js';
import { createRemoteMcpProxy, type ProxyToolSpec } from '../web/mcp-proxy.js';

// ---------------------------------------------------------------------------
// Notion (§4.9 built-in connectors: "Notion and GitHub (remote MCP presets)"). Notion's hosted MCP
// server does the work; sign-in is MCP OAuth discovered from the server (protected-resource
// metadata → Notion's authorization server, DCR), handled by the apps installer.
// ---------------------------------------------------------------------------

export const NOTION_BUNDLE_ID = 'dev.opentruffle.notion';
export const NOTION_MCP_URL = 'https://mcp.notion.com/mcp';

const open = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: true,
});

/** Notion MCP's tools, offered until the server's own list has been cached. */
export const NOTION_DEFAULT_TOOLS: ProxyToolSpec[] = [
  {
    name: 'notion-search',
    description:
      'Search the Notion workspace (and connected sources) by meaning and keywords. Returns pages and databases with their URLs.',
    inputSchema: open({ query: { type: 'string', description: 'What to search for' } }, ['query']),
    annotations: READ,
  },
  {
    name: 'notion-fetch',
    description: 'Read a Notion page or database by URL or ID, including its content as Notion-flavoured Markdown.',
    inputSchema: open({ id: { type: 'string', description: 'Page or database URL or ID' } }, ['id']),
    annotations: READ,
  },
  {
    name: 'notion-create-pages',
    description:
      'Create one or more pages (optionally inside a page or database) with properties and Markdown content.',
    inputSchema: open(
      {
        pages: {
          type: 'array',
          items: open({ properties: { type: 'object' }, content: { type: 'string' } }),
        },
        parent: open({
          page_id: { type: 'string' },
          database_id: { type: 'string' },
          data_source_id: { type: 'string' },
        }),
      },
      ['pages'],
    ),
    annotations: WRITE,
  },
  {
    name: 'notion-update-page',
    description: "Update a page's properties or replace/insert parts of its content.",
    inputSchema: open({ data: open({ page_id: { type: 'string' }, command: { type: 'string' } }, ['page_id']) }, [
      'data',
    ]),
    annotations: DESTRUCTIVE,
  },
  {
    name: 'notion-create-comment',
    description: 'Add a comment to a page.',
    inputSchema: open({ parent: open({ page_id: { type: 'string' } }), rich_text: { type: 'array' } }, ['parent']),
    annotations: WRITE,
  },
  {
    name: 'notion-get-comments',
    description: 'List the comments on a page.',
    inputSchema: open({ page_id: { type: 'string' } }, ['page_id']),
    annotations: READ,
  },
  {
    name: 'notion-get-users',
    description: 'List or search the users in the workspace.',
    inputSchema: open({ query: { type: 'string' } }),
    annotations: READ,
  },
  {
    name: 'notion-get-self',
    description: 'Who the connected Notion account is.',
    inputSchema: open({}),
    annotations: READ,
  },
];

async function bearer(conn: ConnectionCtx, service: string) {
  const token = await conn.secret('access_token');
  if (!token) throw new ToolFailure(`${service} is not signed in; reconnect it in Settings → Apps.`);
  return { authorization: `Bearer ${token}` };
}

export const notionProxy = createRemoteMcpProxy({
  service: 'Notion',
  async endpoint(conn) {
    return { url: NOTION_MCP_URL, headers: await bearer(conn, 'Notion') };
  },
  defaults: NOTION_DEFAULT_TOOLS,
});

export const notion: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: NOTION_BUNDLE_ID,
    name: 'Notion',
    version: '1.0.0',
    description: 'Search, read and write pages and databases in your Notion workspace (Notion’s hosted MCP server).',
    phosphor_icon: 'Notebook',
    connections: 'multi',
    remote_mcp: { url: NOTION_MCP_URL, auth: 'oauth' },
    install_steps: [
      { type: 'oauth', scope: 'connection', provider: { discover: true, scopes: [] }, pkce: true },
      {
        type: 'welcome',
        markdown:
          'Notion is connected. I can search and read the pages you shared during sign-in, and draft or update pages when you allow writes.',
      },
    ],
    permissions_default: 'read_only',
    network: { egress: ['mcp.notion.com', 'api.notion.com'] },
    categories: ['productivity', 'notes'],
    homepage: 'https://developers.notion.com/docs/mcp',
    requires_internet: true,
  },
  foreground: (conn) => notionProxy.tools(conn),
  discover: (conn, signal) => notionProxy.discover(conn, signal),
};
