import { type BuiltinApp, type ConnectionCtx, stripUntrustedUserAction, type Tool } from '@opentruffle/shared';
import { z } from 'zod';
import { assertNotLoopbackOrMetadataHost, guardedDispatcher } from '../web/fetch.js';
import { requestJson } from '../web/http.js';
import { clip, defineTool, READ, requireSecret, ToolFailure, WRITE } from '../web/kit.js';
import { createRemoteMcpProxy, type ProxyToolSpec } from '../web/mcp-proxy.js';

// ---------------------------------------------------------------------------
// Home Assistant (§4.9: "Home Assistant (its MCP server)"). The user's instance runs the
// "Model Context Protocol Server" integration at <url>/api/mcp, which exposes the Assist API
// (HassTurnOn, HassLightSet, GetLiveContext, … for exposed entities). We proxy it with a
// long-lived access token, and add two REST tools that reach every entity regardless of what
// is exposed to Assist: ha_states (read) and ha_call_service (write).
// ---------------------------------------------------------------------------

export const HOMEASSISTANT_BUNDLE_ID = 'dev.opentruffle.homeassistant';

const ENTITY_ID_RE = /^[a-z0-9_]+\.[a-z0-9_]+$/i;
const entityIdArg = z.string().regex(ENTITY_ID_RE, 'invalid entity_id (use domain.name)');

/** Base URL of the instance from the connection's `url` answer (any trailing /api/mcp removed). */
export function haBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ToolFailure(`"${raw}" is not a valid Home Assistant URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    throw new ToolFailure('the Home Assistant URL must be http(s)');
  assertNotLoopbackOrMetadataHost(u.hostname, 'Home Assistant URL');
  const path = u.pathname.replace(/\/+$/, '').replace(/\/api(\/mcp)?$/, '');
  return `${u.origin}${path}`;
}

async function endpointOf(conn: ConnectionCtx) {
  const base = haBaseUrl(await requireSecret(conn, 'url', 'Home Assistant'));
  const token = await requireSecret(conn, 'token', 'Home Assistant');
  return { base, headers: { authorization: `Bearer ${token}` } };
}

const target = {
  name: { type: 'string', description: 'Name of a device or entity' },
  area: { type: 'string', description: 'Name of an area' },
  floor: { type: 'string', description: 'Name of a floor' },
  domain: { type: 'array', items: { type: 'string' }, description: 'Domains such as light, switch, fan' },
  device_class: { type: 'array', items: { type: 'string' } },
};
const intent = (properties: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: { ...target, ...properties },
  additionalProperties: true,
});

/** Assist API tools offered until the instance's own list has been cached. */
export const HA_DEFAULT_TOOLS: ProxyToolSpec[] = [
  {
    name: 'GetLiveContext',
    description: 'Current state of the exposed devices, areas and sensors in the home.',
    inputSchema: { type: 'object', properties: {} },
    annotations: READ,
  },
  {
    name: 'HassTurnOn',
    description: 'Turn on (or open, unlock) a device or entity, by name, area or domain.',
    inputSchema: intent(),
    annotations: WRITE,
  },
  {
    name: 'HassTurnOff',
    description: 'Turn off (or close, lock) a device or entity, by name, area or domain.',
    inputSchema: intent(),
    annotations: WRITE,
  },
  {
    name: 'HassLightSet',
    description: 'Set the brightness (0-100) or colour of lights.',
    inputSchema: intent({
      brightness: { type: 'integer', minimum: 0, maximum: 100 },
      color: { type: 'string' },
      temperature: { type: 'integer', description: 'Colour temperature in kelvin' },
    }),
    annotations: WRITE,
  },
  {
    name: 'HassSetPosition',
    description: 'Set the position (0-100) of covers, blinds or valves.',
    inputSchema: intent({ position: { type: 'integer', minimum: 0, maximum: 100 } }),
    annotations: WRITE,
  },
  {
    name: 'HassMediaPause',
    description: 'Pause a media player.',
    inputSchema: intent(),
    annotations: WRITE,
  },
  {
    name: 'HassMediaUnpause',
    description: 'Resume a media player.',
    inputSchema: intent(),
    annotations: WRITE,
  },
];

export const homeAssistantProxy = createRemoteMcpProxy({
  service: 'Home Assistant',
  async endpoint(conn) {
    const { base, headers } = await endpointOf(conn);
    return { url: `${base}/api/mcp`, headers };
  },
  defaults: HA_DEFAULT_TOOLS,
});

interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
}

function describeState(s: HaState): string {
  const name = typeof s.attributes.friendly_name === 'string' ? s.attributes.friendly_name : '';
  const unit = typeof s.attributes.unit_of_measurement === 'string' ? ` ${s.attributes.unit_of_measurement}` : '';
  return `${s.entity_id}${name ? ` (${name})` : ''}: ${s.state}${unit}`;
}

function restTools(conn: ConnectionCtx): Tool[] {
  const env = { service: 'Home Assistant', conn };
  const dispatcher = guardedDispatcher({ allowPrivateNetworks: true });
  return [
    defineTool(
      {
        name: 'ha_states',
        description:
          'List Home Assistant entities and their current states. Filter by domain (light, sensor, climate, …) and/or a search string matched against entity ids and names; or pass entity_id for one entity with all its attributes.',
        args: z.object({
          domain: z.string().optional(),
          search: z.string().optional(),
          entity_id: entityIdArg.optional(),
          limit: z.number().int().positive().max(500).optional(),
        }),
        annotations: READ,
        async run(a, ctx) {
          const { base, headers } = await endpointOf(conn);
          if (a.entity_id) {
            const s = await requestJson<HaState>(conn.fetch, `${base}/api/states/${encodeURIComponent(a.entity_id)}`, {
              headers,
              dispatcher,
              what: 'Home Assistant',
              signal: ctx.signal,
            });
            if (!s) throw new ToolFailure(`no entity ${a.entity_id}`);
            const safe = stripUntrustedUserAction(s);
            return {
              content: `${describeState(s)}\nattributes: ${clip(JSON.stringify(s.attributes), 4000)}${
                s.last_changed ? `\nlast changed: ${s.last_changed}` : ''
              }`,
              data: safe,
            };
          }
          const states =
            (await requestJson<HaState[]>(conn.fetch, `${base}/api/states`, {
              headers,
              dispatcher,
              what: 'Home Assistant',
              signal: ctx.signal,
            })) ?? [];
          const q = a.search?.toLowerCase().trim();
          const hits = states
            .filter((s) => !a.domain || s.entity_id.startsWith(`${a.domain}.`))
            .filter((s) => !q || describeState(s).toLowerCase().includes(q))
            .sort((x, y) => x.entity_id.localeCompare(y.entity_id));
          const limit = a.limit ?? 100;
          const lines = hits.slice(0, limit).map(describeState);
          if (hits.length > limit) lines.push(`… ${hits.length - limit} more; narrow with domain or search`);
          return {
            content: lines.length ? lines.join('\n') : 'No matching entities.',
            data: hits.slice(0, limit).map((s) => ({ entity_id: s.entity_id, state: s.state })),
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'ha_call_service',
        description:
          'Call a Home Assistant service (action), e.g. domain "light", service "turn_on", entity_id "light.kitchen", data {"brightness_pct": 40}. Returns the entities whose state changed.',
        args: z.object({
          domain: z.string().regex(/^[a-z0-9_]+$/),
          service: z.string().regex(/^[a-z0-9_]+$/),
          entity_id: z.union([entityIdArg, z.array(entityIdArg)]).optional(),
          data: z.record(z.string(), z.unknown()).optional(),
        }),
        annotations: WRITE,
        async run(a, ctx) {
          const { base, headers } = await endpointOf(conn);
          const changed =
            (await requestJson<HaState[]>(conn.fetch, `${base}/api/services/${a.domain}/${a.service}`, {
              method: 'POST',
              headers,
              dispatcher,
              json: { ...(a.data ?? {}), ...(a.entity_id ? { entity_id: a.entity_id } : {}) },
              what: 'Home Assistant',
              signal: ctx.signal,
            })) ?? [];
          const list = Array.isArray(changed) ? changed : [];
          return {
            content: `Called ${a.domain}.${a.service}.${
              list.length ? `\nChanged:\n${list.map(describeState).join('\n')}` : ' No entity state changed.'
            }`,
            data: list.map(stripUntrustedUserAction),
          };
        },
      },
      env,
    ),
  ];
}

export const homeassistant: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: HOMEASSISTANT_BUNDLE_ID,
    name: 'Home Assistant',
    version: '1.0.0',
    description: 'Control and read your smart home through Home Assistant’s MCP server and REST API.',
    phosphor_icon: 'HouseLine',
    connections: 'multi',
    install_steps: [
      {
        type: 'text',
        id: 'url',
        scope: 'connection',
        label: 'Home Assistant URL',
        placeholder: 'http://homeassistant.local:8123',
        help: 'Enable the "Model Context Protocol Server" integration in Home Assistant (Settings → Devices & services) so its Assist tools are available.',
        validator: '^https?://[^\\s]+$',
      },
      {
        type: 'secret',
        id: 'token',
        scope: 'connection',
        label: 'Long-lived access token',
        help: 'In Home Assistant open your profile → Security → Long-lived access tokens → Create token.',
      },
      {
        type: 'welcome',
        markdown:
          'Home Assistant is connected. Ask me about the house or to change lights, climate and media; writes follow your permission setting.',
      },
    ],
    permissions_default: 'read_only',
    categories: ['home'],
    homepage: 'https://www.home-assistant.io/integrations/mcp_server/',
    requires_internet: false,
  },
  foreground: (conn) => [...homeAssistantProxy.tools(conn), ...restTools(conn)],
  discover: async (conn, signal) => [...(await homeAssistantProxy.discover(conn, signal)), ...restTools(conn)],
};
