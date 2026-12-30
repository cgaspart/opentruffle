import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AppManifest,
  BUILTIN_TOOL_ARGS,
  buildPath,
  CARD_DATA_BY_KIND,
  CardAction,
  CardDraft,
  CardKind,
  CycleLine,
  DatasetRecord,
  defaultSettings,
  EPHEMERAL_EVENTS,
  EVENT_PAYLOADS,
  EVENT_TYPES,
  jsonSchemaFileContent,
  MIGRATION_RANGES,
  NODE_DATA_BY_KIND,
  NodeKind,
  OtConfig,
  openaiRoutes,
  parseEvent,
  RERANK_ENGINE_DEFAULTS,
  ReflectorOutput,
  RetrieveOpts,
  routes,
  ScheduleSpec,
  SendMessage,
  settingsSeedFromConfig,
  TRAINER_JSON_SCHEMAS,
  TrainerConfig,
  TrainerEvalsFile,
  TrainerMetricsFile,
  trainerJsonSchemas,
} from '../src/index.js';

/** Hono-style matcher for a route path (`:param` matches one segment). */
const pathMatcher = (path: string) =>
  new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[a-zA-Z_]+/g, '[^/]+')}$`);

describe('API route table', () => {
  it('has unique, well-formed keys matching method + path', () => {
    for (const [key, r] of Object.entries({ ...routes, ...openaiRoutes })) {
      expect(key).toBe(`${r.method} ${r.path}`);
      expect(r.path.startsWith('/')).toBe(true);
      if (r.path.includes(':')) expect(r, key).toHaveProperty('params');
    }
  });

  it('covers every route listed in §3.4', () => {
    const required = [
      'POST /auth/setup',
      'POST /auth/login',
      'POST /auth/passkey/register/options',
      'POST /auth/passkey/login/verify',
      'POST /auth/recovery',
      'POST /auth/logout',
      'GET /devices',
      'DELETE /devices/:id',
      'POST /devices/:id/push',
      'GET /push/vapid',
      'GET /api-keys',
      'POST /api-keys',
      'DELETE /api-keys/:id',
      'GET /threads',
      'POST /threads',
      'PATCH /threads/:id',
      'POST /threads/:id/hide',
      'POST /threads/:id/restore',
      'POST /threads/:id/read',
      'POST /threads/:id/interrupt',
      'GET /threads/:id/nodes',
      'POST /threads/:id/messages',
      'GET /nodes/:id',
      'POST /approvals/:id',
      'GET /search',
      'POST /attachments',
      'GET /attachments/:id',
      'GET /attachments/:id/thumb',
      'GET /runs/:id/events',
      'GET /home/cards',
      'POST /home/cards/:id/dismiss',
      'POST /home/cards/:id/engage',
      'POST /home/cards/:id/action',
      'POST /home/cards/:id/ask',
      'GET /schedules',
      'POST /schedules',
      'PATCH /schedules/:id',
      'DELETE /schedules/:id',
      'POST /schedules/:id/run',
      'GET /memory/profile',
      'POST /memory/profile',
      'PATCH /memory/profile/:id',
      'DELETE /memory/profile/:id',
      'GET /memory/items',
      'POST /memory/items',
      'PATCH /memory/items/:id',
      'DELETE /memory/items/:id',
      'GET /memory/tags',
      'GET /memory/insights',
      'PATCH /memory/insights/:id',
      'DELETE /memory/insights/:id',
      'GET /memory/custom-instructions',
      'PUT /memory/custom-instructions',
      'GET /memory/entities',
      'GET /memory/entities/:id',
      'GET /map',
      'GET /map/clusters/:id/items',
      'POST /map/query',
      'POST /map/projects',
      'GET /dreams',
      'GET /dreams/:id',
      'GET /dreams/pending-lessons',
      'POST /lessons/:id/reject',
      'POST /lessons/:id/restore',
      'POST /adapters/:id/activate',
      'POST /adapters/reset',
      'POST /dreams/run-now',
      'POST /dreams/wake',
      'GET /dreams/settings',
      'PUT /dreams/settings',
      'GET /apps/catalog',
      'GET /apps',
      'POST /apps/install',
      'POST /apps/install/:session/step',
      'DELETE /apps/:id',
      'GET /apps/:id/connections',
      'POST /apps/:id/connections',
      'PATCH /connections/:id',
      'POST /connections/:id/reconnect',
      'DELETE /connections/:id',
      'GET /oauth/callback',
      'POST /apps/context',
      'GET /permissions/global',
      'PUT /permissions/global',
      'POST /speech/transcribe',
      'POST /speech/tts',
      'POST /meetings',
      'POST /meetings/:id/audio',
      'POST /meetings/:id/end',
      'GET /system/status',
      'GET /system/profile',
      'PUT /system/profile',
      'POST /system/airgap',
      'GET /system/airgap/verify',
      'POST /system/remote',
      'GET /system/updates',
      'POST /system/updates/apply',
      'POST /system/backup',
      'POST /system/factory-reset',
      'GET /settings',
      'PUT /settings',
      'POST /shortcuts/ask',
      'GET /shortcuts/summary',
      'GET /events',
    ];
    for (const k of required) expect(Object.keys(routes), k).toContain(k);
    expect(Object.keys(openaiRoutes)).toEqual(['GET /v1/models', 'POST /v1/chat/completions', 'POST /v1/embeddings']);
  });

  it('registers static paths before any :param sibling that would shadow them', () => {
    const all = Object.values(routes);
    for (let i = 0; i < all.length; i++) {
      const a = all[i]!;
      if (!a.path.includes(':')) continue;
      const re = pathMatcher(a.path);
      for (const b of all.slice(i + 1)) {
        if (b.method !== a.method || b.path === a.path) continue;
        // b would be swallowed by a when b's literal path matches a's pattern.
        expect(re.test(b.path), `${a.method} ${a.path} precedes ${b.method} ${b.path}`).toBe(false);
      }
    }
  });

  it('covers the v1 routes added after review (M7, Settings, D9, presence)', () => {
    for (const k of [
      'GET /map/search',
      'GET /map/items',
      'GET /auth/passkeys',
      'DELETE /auth/passkeys/:id',
      'POST /auth/passphrase',
      'POST /auth/recovery-codes',
      'GET /system/logs',
      'POST /system/export',
      'GET /system/lan/ca.crt',
      'POST /ambient',
      'GET /apps/install/:session',
      'DELETE /apps/install/:session',
      'POST /threads/:id/reset',
      'POST /presence',
    ]) {
      expect(Object.keys(routes), k).toContain(k);
    }
    expect(routes['GET /map/items'].query.parse({ ids: 'a,b' })).toEqual({ ids: ['a', 'b'] });
    expect(routes['POST /threads/:id/reset'].body.parse({})).toEqual({ hard: false });
    expect(routes['GET /system/logs'].query.parse({})).toEqual({ tail: 200 });
  });

  it('validates representative bodies', () => {
    expect(routes['POST /threads/:id/messages'].body.parse({ text: 'hi' })).toEqual({
      text: 'hi',
      attachment_ids: [],
      mode: 'send',
    });
    expect(() => SendMessage.parse({ text: 'hi', mode: 'shout' })).toThrow();
    expect(routes['GET /threads'].query.parse({ include_hidden: 'true' })).toEqual({ include_hidden: true });
    expect(routes['GET /threads/:id/nodes'].params.parse({ id: '-1' })).toEqual({ id: -1 });
  });

  it('buildPath substitutes and encodes params', () => {
    expect(buildPath('/threads/:id/nodes', { id: -1 })).toBe('/threads/-1/nodes');
    expect(buildPath('/apps/install/:session/step', { session: 'a b' })).toBe('/apps/install/a%20b/step');
    expect(() => buildPath('/nodes/:id')).toThrow(/missing path param/);
  });
});

describe('events', () => {
  it('lists every §3.4 event type', () => {
    expect(EVENT_TYPES.sort()).toEqual(
      [
        'thread.updated',
        'node.created',
        'node.delta',
        'node.completed',
        'node.updated',
        'run.status',
        'approval.created',
        'approval.decided',
        'card.upserted',
        'card.removed',
        'schedule.fired',
        'memory.changed',
        'map.updated',
        'dream.progress',
        'dream.finished',
        'app.needs_auth',
        'app.installed',
        'app.updated',
        'app.reconnected',
        'app.install_ended',
        'notification',
        'system.status',
        'ambient.state',
        'meeting.updated',
        'meeting.transcript',
        'server_task.updated',
      ].sort(),
    );
  });

  it('parses envelopes and rejects unknown types', () => {
    const e = parseEvent({
      seq: 1,
      ts: 2,
      type: 'dream.progress',
      payload: { dream_id: 'd', phase: 'training', pct: 40 },
    });
    expect(e.type).toBe('dream.progress');
    expect(() => parseEvent({ seq: 1, ts: 2, type: 'x.y', payload: {} })).toThrow(/unknown event type/);
    expect(Object.keys(EVENT_PAYLOADS)).toHaveLength(26);
    expect(EPHEMERAL_EVENTS.has('node.updated')).toBe(false);
    expect(
      EVENT_PAYLOADS['node.delta'].parse({ node_id: 1, run_id: 'r', channel: 'progress', delta: 'x' }).channel,
    ).toBe('progress');
  });
});

describe('domain schemas', () => {
  it('cards: one data schema per kind, discriminated drafts with defaults', () => {
    expect(Object.keys(CARD_DATA_BY_KIND).sort()).toEqual([...CardKind.options].sort());
    const d = CardDraft.parse({
      kind: 'tiles',
      title: 'Balances',
      dedupe_key: 'balances',
      data: { tiles: [{ label: 'Checking', value: '$4,210' }] },
    });
    expect(d).toMatchObject({ priority: 50, actions: [], source_context_ids: [] });
    expect(() => CardDraft.parse({ kind: 'tiles', title: 'x', dedupe_key: 'k', data: { rows: [] } })).toThrow();
  });

  it('cards: actions are tool calls or navigation', () => {
    expect(CardAction.parse({ type: 'tool', id: 'a', label: 'Reorder', tool: 'erewhon.main.order' })).toMatchObject({
      args: {},
      style: 'secondary',
    });
    expect(
      CardAction.parse({ type: 'navigate', id: 's', label: 'Sign in', href: '/api/browser/vnc?profile=x' }).type,
    ).toBe('navigate');
    expect(() => CardAction.parse({ type: 'navigate', id: 's', label: 'Sign in' })).toThrow();
    expect(() => CardAction.parse({ id: 'a', label: 'x', tool: 't' })).toThrow();
  });

  it('nodes: one data schema per kind', () => {
    expect(Object.keys(NODE_DATA_BY_KIND).sort()).toEqual([...NodeKind.options].sort());
  });

  it('schedules: the A3 shapes', () => {
    expect(
      ScheduleSpec.parse({ kind: 'interval', every: '15m', daily_window: ['08:00', '22:00'], allowed_days: ['mon'] })
        .kind,
    ).toBe('interval');
    expect(ScheduleSpec.parse({ kind: 'times', run_times: ['09:00'] }).kind).toBe('times');
    expect(() => ScheduleSpec.parse({ kind: 'interval', every: 'often' })).toThrow();
  });

  it('apps: parses the §4.9 example manifest', () => {
    const m = AppManifest.parse({
      manifest_version: 1,
      bundle_id: 'dev.example.whoop',
      name: 'Whoop',
      description: 'Recovery, sleep and strain from your Whoop account.',
      icon: 'icon.png',
      image: 'ghcr.io/example/ot-whoop@sha256:abc',
      connections: 'multi',
      foreground: { mcp: { port: 8080, path: '/mcp' } },
      background: {
        command: ['python', '-m', 'whoop.cycle'],
        default_schedule: { kind: 'interval', every: '1h', daily_window: ['06:00', '23:00'] },
      },
      remote_mcp: null,
      install_steps: [
        {
          type: 'oauth',
          scope: 'connection',
          provider: { authorize_url: 'https://a', token_url: 'https://t', scopes: ['read'] },
          pkce: true,
        },
        { type: 'text', id: 'region', label: 'Region', validator: '^(us|eu)$' },
        { type: 'secret', id: 'api_key', label: 'API key' },
        { type: 'browser_login', url: 'https://www.example.com/login', profile: 'example' },
        { type: 'bash', scope: 'install', run: 'python -m whoop.setup' },
        { type: 'welcome', markdown: 'Connected!' },
      ],
      permissions_default: 'read_only',
      network: { egress: ['api.prod.whoop.com'] },
    });
    expect(m.install_steps).toHaveLength(6);
    expect(CycleLine.parse({ type: 'context', content: 'x' })).toMatchObject({ priority: 'normal', uris: [] });
  });

  it('memory: reflector output defaults and structured bi-temporal fields', () => {
    expect(ReflectorOutput.parse({})).toEqual({ profile: [], memories: [], insights: [], corrections: [] });
    const full = ReflectorOutput.parse({
      memories: [
        {
          op: 'create',
          kind: 'decision',
          text: 'Acme standardized on PostgreSQL 16 on 2026-12-08.',
          valid_from: 1_796_688_000_000,
          confidence: 0.95,
          entities: [{ kind: 'org', name: 'Acme', aliases: ['Acme Corp'] }],
        },
      ],
      relations: [{ from: { kind: 'org', name: 'Acme' }, rel: 'uses', to: { kind: 'topic', name: 'PostgreSQL 16' } }],
    });
    expect(full.memories[0]?.kind).toBe('decision');
    expect(full.relations).toHaveLength(1);
    expect(RetrieveOpts.parse({ as_of: 1000, graph_hops: 2, rerank: true, include_historical: true })).toMatchObject({
      as_of: 1000,
      graph_hops: 2,
      rerank: true,
      include_historical: true,
    });
    expect(RERANK_ENGINE_DEFAULTS.hfRepo).toBe('ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF');
  });

  it('dream: trainer config defaults match §4.7.3/§4.7.4', () => {
    const c = TrainerConfig.parse({
      schema_version: 1,
      night: '2026-12-08',
      output_adapter_id: 'a1',
      init_adapter_dir: null,
      teacher_adapter_dir: null,
      best_adapter_dir: null,
      deadline: 1,
    });
    expect(c.lora).toEqual({ r: 16, alpha: 32, dropout: 0.05 });
    expect(c.loss).toMatchObject({ topk: 64, edge_mask: 4, gamma: 8, beta: 2, future_window: 16 });
    expect(c.optim).toMatchObject({ lr: 1e-4, effective_batch: 16, max_seq_len: 8192 });
    const anchor = DatasetRecord.parse({
      type: 'anchor',
      id: 'x',
      source: 'bundled',
      prompt: [{ role: 'user', content: 'hi' }],
      completion: {
        role: 'assistant',
        content: null,
        reasoning_content: 'look it up',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{"q":"x"}' } }],
      },
    });
    expect(anchor).toMatchObject({ type: 'anchor', tools: [], chat_template_kwargs: {} });
    expect(() =>
      DatasetRecord.parse({ type: 'anchor', id: 'x', source: 'bundled', prompt: [], completion: 'yo' }),
    ).toThrow();
    expect(() =>
      DatasetRecord.parse({
        type: 'personalization',
        id: 'p',
        lesson_id: null,
        kind: 'authored',
        prompt: [],
        target: 'a',
        contrast: 'b',
      }),
    ).toThrow(); // target_role is required
    expect(TrainerEvalsFile.parse({ schema_version: 1, likelihood: [], personalization: [] }).likelihood).toEqual([]);
    expect(
      TrainerMetricsFile.parse({ schema_version: 1, adapter_dir: '/adapters/a1', gguf_path: null }).gguf_path,
    ).toBeNull();
  });

  it('dream: committed JSON Schemas for the Python trainer are up to date', () => {
    const docs = trainerJsonSchemas();
    expect(Object.keys(docs).sort()).toEqual(Object.keys(TRAINER_JSON_SCHEMAS).sort());
    for (const [name, doc] of Object.entries(docs)) {
      const file = new URL(`../schemas/${name}.schema.json`, import.meta.url);
      let committed = '';
      try {
        committed = readFileSync(file, 'utf8');
      } catch {}
      expect(committed, `schemas/${name}.schema.json is stale: run pnpm --filter @opentruffle/shared gen:schemas`).toBe(
        jsonSchemaFileContent(doc),
      );
    }
  });

  it('tools: every §4.2 tool has an argument schema', () => {
    for (const t of [
      'tools_find',
      'app_call',
      'history_expand',
      'home_card_upsert',
      'notify_user',
      'browser_open',
      'tool_create',
      'map_query',
      'ambient_set',
      'ask_frontier',
    ]) {
      expect(BUILTIN_TOOL_ARGS).toHaveProperty(t);
    }
  });

  it('config: defaults and migration ranges', () => {
    const c = OtConfig.parse({});
    expect(c.server.port).toBe(7300);
    expect(defaultSettings().dream.window).toEqual(['01:00', '07:00']);
    // toml dream keys are first-boot seeds only; settings are authoritative.
    expect(c.dream).toEqual({ trainer_image: 'ghcr.io/cgaspart/dream-trainer:latest' });
    expect(settingsSeedFromConfig(c)).toEqual({});
    expect(settingsSeedFromConfig(OtConfig.parse({ dream: { window: ['02:00', '06:00'] } })).dream).toEqual({
      ...defaultSettings().dream,
      window: ['02:00', '06:00'],
    });
    const ranges = Object.values(MIGRATION_RANGES).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; i++) expect(ranges[i]![0]).toBeGreaterThan(ranges[i - 1]![1]);
  });
});
