import type {
  Adapter,
  ApiKey,
  App,
  CatalogEntry,
  Connection,
  Device,
  DreamSettings,
  Entity,
  EntityLink,
  Insight,
  Memory,
  Passkey,
  ProfileEntry,
  Schedule,
  Settings,
  UserTool,
} from '@opentruffle/shared';

/**
 * Seed data for the Settings and onboarding fake backend. Only `import type` from shared, so Node
 * runs this file directly with type stripping (Playwright's web server).
 */

const DAY = 86_400_000;
export const utc = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d);

export function defaultSettings(): Settings {
  return {
    user_name: 'Sam',
    assistant_name: 'Juniper',
    timezone: 'Europe/Lisbon',
    locale: 'en-US',
    onboarding_complete: true,
    global_permission: 'read_only',
    auto_pay_under_usd: null,
    custom_instructions: 'Keep replies short unless I ask for detail.',
    quiet_hours: { enabled: true, start: '23:00', end: '07:30' },
    notify_channels: { telegram_chat_id: null, ntfy_url: null, ntfy_topic: null, min_urgency_outside_push: 'high' },
    audio: { voice: 'af_heart', auto_speak: false, mic_device_id: null },
    ambient: {
      provider: 'wled',
      wled_url: 'http://192.168.1.40',
      ha_entity_id: null,
      theme: 'default',
      dim: { enabled: false, from: '20:00', to: '06:00' },
    },
    frontier: { enabled: false, provider: null, model: null, approval: 'per_use' },
    web_search: { provider: 'searxng' },
    briefing: { enabled: true, time: '08:30' },
    airgap: false,
    remote: { enabled: false, login_server: null },
    update_check: false,
    dream: {
      enabled: true,
      window: ['01:00', '07:00'],
      duration: 'regular',
      review_before: false,
      mode: 'weights',
      mode_reason: null,
    },
    map_rebuild_every: '6h',
    reasoning_effort: 'low',
    server_tasks: {
      enabled: false,
      auto_model_downloads: true,
      model_storage_budget_gb: 50,
      trusted_model_orgs: ['mistralai', 'bartowski', 'unsloth', 'ggml-org', 'Qwen', 'meta-llama', 'mradermacher'],
      project_folders: [],
      system_changes: 'ask_once',
      allow_advanced_commands: false,
      max_parallel_tasks: 3,
      policy_version: 1,
    },
  };
}

/** What a brand-new box reports before onboarding. */
export function freshSettings(): Settings {
  return {
    ...defaultSettings(),
    user_name: '',
    assistant_name: 'opentruffle',
    timezone: 'UTC',
    onboarding_complete: false,
    custom_instructions: '',
    ambient: { ...defaultSettings().ambient, provider: 'none', wled_url: null },
  };
}

export function dreamSettingsOf(s: Settings): DreamSettings {
  return {
    window: s.dream.window,
    duration: s.dream.duration,
    review_before: s.dream.review_before,
    enabled: s.dream.enabled,
  };
}

// --- memory ------------------------------------------------------------------------------------------

function mem(p: Partial<Memory> & Pick<Memory, 'id' | 'text'>, now: number): Memory {
  return {
    kind: 'fact',
    tags: [],
    entity_ids: [],
    importance: 0.5,
    confidence: 0.9,
    trust: 'user',
    valid_from: null,
    valid_to: null,
    source_node_ids: [],
    superseded_by: null,
    retired_at: null,
    retire_reason: null,
    created_by: 'agent',
    created_at: now - 30 * DAY,
    updated_at: now - 30 * DAY,
    ...p,
  };
}

/**
 * Bi-temporal memories (§4.6): two chains with history and a retraction.
 * - Employer changed over time: v1 [2024-03-01, 2025-09-01), v2 from 2025-09-01.
 * - A correction: the old row is closed with an empty interval (valid_to == valid_from).
 * - A retraction: retired, never superseded.
 */
export function seedMemories(now: number): Memory[] {
  const employerV2 = 'mem_employer_2';
  const partnerV2 = 'mem_partner_2';
  return [
    mem(
      {
        id: 'mem_employer_1',
        text: 'Sam works at Fable Labs as a product designer.',
        tags: ['work'],
        entity_ids: ['ent_fable'],
        valid_from: utc(2024, 3, 1),
        valid_to: utc(2025, 9, 1),
        superseded_by: employerV2,
        created_at: utc(2024, 3, 2),
        updated_at: utc(2025, 9, 2),
      },
      now,
    ),
    mem(
      {
        id: employerV2,
        text: 'Sam works at Northwind as design lead.',
        tags: ['work'],
        entity_ids: ['ent_northwind'],
        importance: 0.8,
        valid_from: utc(2025, 9, 1),
        created_at: utc(2025, 9, 2),
        updated_at: utc(2025, 9, 2),
      },
      now,
    ),
    mem(
      {
        id: 'mem_partner_1',
        text: 'Sam’s partner is called Alex.',
        tags: ['family'],
        valid_from: utc(2025, 1, 10),
        valid_to: utc(2025, 1, 10),
        superseded_by: partnerV2,
        created_at: utc(2025, 1, 10),
        updated_at: utc(2025, 2, 1),
      },
      now,
    ),
    mem(
      {
        id: partnerV2,
        text: 'Sam’s partner is called Alix.',
        tags: ['family'],
        importance: 0.9,
        valid_from: utc(2025, 1, 10),
        created_by: 'user',
        created_at: utc(2025, 2, 1),
        updated_at: utc(2025, 2, 1),
      },
      now,
    ),
    mem(
      {
        id: 'mem_peanuts',
        text: 'Sam is allergic to peanuts.',
        tags: ['health', 'food'],
        retired_at: now - 10 * DAY,
        retire_reason: 'Sam said this was never true.',
        created_at: now - 60 * DAY,
        updated_at: now - 10 * DAY,
      },
      now,
    ),
    mem(
      { id: 'mem_coffee', kind: 'preference', text: 'Prefers flat whites, no sugar.', tags: ['food'], importance: 0.4 },
      now,
    ),
    mem(
      {
        id: 'mem_lisbon',
        kind: 'episode',
        text: 'Weekend trip to Lisbon planned for the second week of March.',
        tags: ['travel'],
        valid_from: utc(2026, 3, 13),
        valid_to: utc(2026, 3, 16),
        importance: 0.6,
      },
      now,
    ),
    mem(
      {
        id: 'mem_standup',
        kind: 'decision',
        text: 'Team stand-ups move to 9:30 on Mondays and Thursdays.',
        tags: ['work', 'meetings'],
        created_by: 'user',
      },
      now,
    ),
    mem(
      {
        id: 'mem_run',
        kind: 'preference',
        text: 'Likes to run before work, around 6:45.',
        tags: ['health', 'routine'],
      },
      now,
    ),
    mem({ id: 'mem_fig', text: 'Keeps a fig tree on the balcony.', tags: ['home'], importance: 0.2 }, now),
    mem(
      {
        id: 'mem_mum_bday',
        text: 'Mum’s birthday is on 14 May.',
        tags: ['family', 'dates'],
        importance: 0.9,
        created_by: 'user',
      },
      now,
    ),
    mem(
      { id: 'mem_metric', kind: 'preference', text: 'Uses metric units and 24-hour times.', tags: ['preferences'] },
      now,
    ),
  ];
}

export function seedProfile(now: number): ProfileEntry[] {
  const row = (id: string, key: string, value: string, days: number): ProfileEntry => ({
    id,
    key,
    value,
    source_node_ids: [],
    valid_from: now - days * DAY,
    valid_to: null,
    superseded_by: null,
    trust: 'user',
    created_at: now - days * DAY,
    updated_at: now - days * DAY,
    retired_at: null,
  });
  return [
    row('prof_home', 'Home', 'Lisbon, Portugal', 200),
    row('prof_work', 'Work', 'Design lead at Northwind', 90),
    row('prof_languages', 'Languages', 'English, Portuguese', 300),
  ];
}

export function seedInsights(now: number): Insight[] {
  return [
    {
      id: 'ins_short',
      text: 'Sam prefers short answers with the key point first.',
      scope: 'global',
      scope_ref: null,
      created_at: now - 40 * DAY,
      updated_at: now - 5 * DAY,
      retired_at: null,
    },
    {
      id: 'ins_calendar',
      text: 'Check the calendar before proposing any meeting time.',
      scope: 'situational',
      scope_ref: 'scheduling',
      created_at: now - 20 * DAY,
      updated_at: now - 20 * DAY,
      retired_at: null,
    },
    {
      id: 'ins_old',
      text: 'Sam wants formal emails.',
      scope: 'global',
      scope_ref: null,
      created_at: now - 120 * DAY,
      updated_at: now - 60 * DAY,
      retired_at: now - 60 * DAY,
    },
  ];
}

export function seedEntities(now: number): { entities: Entity[]; links: EntityLink[] } {
  const ent = (id: string, kind: Entity['kind'], name: string, summary: string, aliases: string[] = []): Entity => ({
    id,
    kind,
    name,
    aliases,
    summary,
    avatar_attachment_id: null,
    created_at: now - 100 * DAY,
    updated_at: now - 3 * DAY,
  });
  return {
    entities: [
      ent('ent_alix', 'person', 'Alix', 'Sam’s partner.', ['Alex']),
      ent('ent_northwind', 'org', 'Northwind', 'Where Sam works since September 2025.'),
      ent('ent_fable', 'org', 'Fable Labs', 'Sam’s previous employer.'),
      ent('ent_lisbon_trip', 'project', 'Lisbon weekend', 'Trip planned for March.'),
    ],
    links: [
      {
        entity_id: 'ent_northwind',
        target_type: 'memory',
        target_id: 'mem_employer_2',
        rel: 'about',
        weight: 1,
        valid_from: utc(2025, 9, 1),
        valid_to: null,
      },
      {
        entity_id: 'ent_fable',
        target_type: 'memory',
        target_id: 'mem_employer_1',
        rel: 'about',
        weight: 1,
        valid_from: utc(2024, 3, 1),
        valid_to: utc(2025, 9, 1),
      },
    ],
  };
}

// --- apps ----------------------------------------------------------------------------------------

export function appOf(
  id: string,
  name: string,
  source: App['source'],
  now: number,
  o: { connections?: 'single' | 'multi'; description?: string } = {},
): App {
  return {
    id,
    name,
    version: '1.2.0',
    source,
    manifest: {
      manifest_version: 1,
      bundle_id: id,
      name,
      version: '1.2.0',
      description: o.description ?? '',
      connections: o.connections ?? 'single',
      install_steps: [],
      permissions_default: 'read_only',
      requires_internet: true,
    },
    image_digest: source === 'container' ? `sha256:${'a'.repeat(64)}` : null,
    enabled: true,
    installed_at: now - 50 * DAY,
    updated_at: now - 5 * DAY,
  };
}

export function connectionOf(
  id: string,
  appId: string,
  label: string,
  now: number,
  p: Partial<Connection> = {},
): Connection {
  return {
    id,
    app_id: appId,
    label,
    account_hint: null,
    permission: 'default',
    review_notes: null,
    allow_proactive_writes: false,
    vault_ref: `vault:${id}`,
    status: 'ok',
    consecutive_auth_failures: 0,
    created_at: now - 40 * DAY,
    ...p,
  };
}

export function seedApps(now: number): { apps: App[]; connections: Connection[] } {
  return {
    apps: [
      appOf('com.google.calendar', 'Google Calendar', 'builtin', now, { description: 'Events and invitations.' }),
      appOf('com.slack', 'Slack', 'container', now, {
        connections: 'multi',
        description: 'Messages and mentions from your workspaces.',
      }),
    ],
    connections: [
      connectionOf('con_cal', 'com.google.calendar', 'personal', now, { account_hint: 'sam@example.com' }),
      connectionOf('con_slack_work', 'com.slack', 'work', now, {
        account_hint: 'northwind.slack.com',
        permission: 'auto_review',
        review_notes: 'Replies in team channels are fine.',
      }),
      connectionOf('con_slack_club', 'com.slack', 'running club', now, {
        account_hint: 'lisbonrunners.slack.com',
        status: 'needs_auth',
        consecutive_auth_failures: 3,
      }),
    ],
  };
}

export function seedCatalog(): CatalogEntry[] {
  const entry = (bundle_id: string, name: string, description: string, categories: string[]): CatalogEntry => ({
    bundle_id,
    name,
    description,
    version: '1.2.0',
    manifest_url: `https://raw.githubusercontent.com/opentruffle/apps/main/${bundle_id}/manifest.json`,
    categories,
    builtin: false,
  });
  return [
    entry('com.google.gmail', 'Gmail', 'Read, search and draft email.', ['mail']),
    entry('com.google.calendar', 'Google Calendar', 'Events and invitations.', ['calendar']),
    entry('com.slack', 'Slack', 'Messages and mentions from your workspaces.', ['chat']),
    entry('so.notion', 'Notion', 'Pages and databases you share with it.', ['notes']),
    entry('org.telegram', 'Telegram', 'Chat with your assistant from Telegram.', ['chat']),
    entry('com.github', 'GitHub', 'Issues, pull requests and notifications.', ['dev']),
    entry('io.homeassistant', 'Home Assistant', 'Lights and sensors in your home.', ['home']),
    {
      ...entry(
        'dev.opentruffle.feeds',
        'RSS & Atom feeds',
        'Follow news sites and blogs by their RSS, Atom or JSON feeds.',
        ['news'],
      ),
      builtin: true,
    },
  ];
}

/** A third-party catalog app marked unofficial. Not in seedCatalog: onboarding counts those. */
export function seedUnofficialEntry(): CatalogEntry {
  return {
    bundle_id: 'dev.community.whoop',
    name: 'Whoop (community)',
    description: 'Recovery, sleep and strain from your Whoop account.',
    version: '0.4.0',
    manifest_url: 'https://raw.githubusercontent.com/opentruffle/apps/main/dev.community.whoop/manifest.json',
    categories: ['health', 'unofficial'],
    builtin: false,
  };
}

// --- self-authored tools, skills and browser profiles (A13, A15, A16) ------------------------------

export function seedUserTools(now: number): UserTool[] {
  const tool = (name: string, description: string, input_schema: UserTool['input_schema'], version: number) => ({
    id: `ut_${name}`,
    name,
    description,
    input_schema,
    path: `/var/lib/opentruffle/tools/${name}`,
    version,
    created_by_node_id: null,
    enabled: true,
    created_at: now - 3 * DAY,
  });
  return [
    tool('prs_waiting', 'Gate: wake when GitHub PRs wait for my review', { type: 'object', properties: {} }, 2),
    tool(
      'weekly_digest',
      'Summarise the week from mail and calendar',
      { type: 'object', properties: { since: { type: 'string' } } },
      1,
    ),
  ];
}

export const USER_TOOL_CODE: Record<string, string> = {
  prs_waiting:
    'def run(args, ot):\n    prs = ot.call_tool("github.me.list_review_requests", {}).json()\n    return {"wake": bool(prs), "context": f"{len(prs)} PRs wait for you"}\n',
  weekly_digest: 'def run(args, ot):\n    return "digest"\n',
};

export function seedSkills(): {
  name: string;
  description: string;
  source: 'installed' | 'data' | 'bundled';
  app_id: string | null;
}[] {
  return [
    { name: 'amc-tickets', description: 'Buy movie tickets on amctheatres.com', source: 'bundled', app_id: null },
    {
      name: 'led-effects',
      description: 'Colour patterns for the LED ring',
      source: 'installed',
      app_id: 'dev.example.led',
    },
  ];
}

export interface FakeProfileAccess {
  profile: string;
  signed_in: boolean;
  signed_in_at: number | null;
  sites: { site: string; granted_at: number }[];
}

export function seedBrowserProfiles(now: number): FakeProfileAccess[] {
  return [
    {
      profile: 'amc',
      signed_in: true,
      signed_in_at: now - 2 * DAY,
      sites: [{ site: 'amctheatres.com', granted_at: now - 2 * DAY }],
    },
    { profile: 'default', signed_in: false, signed_in_at: null, sites: [] },
    { profile: 'robinhood', signed_in: true, signed_in_at: now - DAY, sites: [] },
  ];
}

// --- schedules -------------------------------------------------------------------------------------

export function seedSchedules(now: number): Schedule[] {
  const base = (p: Partial<Schedule> & Pick<Schedule, 'id' | 'name' | 'spec' | 'action'>): Schedule => ({
    owner: 'user',
    app_id: null,
    kind: p.spec.kind,
    gate_tool: null,
    enabled: true,
    next_run_at: now + 3_600_000,
    last_run_at: null,
    last_status: null,
    created_at: now - 20 * DAY,
    ...p,
  });
  return [
    base({
      id: 'sch_inbox',
      name: 'Morning inbox sweep',
      spec: { kind: 'times', run_times: ['08:00'], allowed_days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
      action: {
        type: 'prompt',
        prompt: 'Check my inbox for anything urgent and tell me only if something needs me today.',
      },
      next_run_at: now + 5 * 3_600_000,
      last_run_at: now - 19 * 3_600_000,
      last_status: 'ok',
    }),
    base({
      id: 'sch_review',
      name: 'Weekly review',
      spec: { kind: 'cron', expr: '0 17 * * 5' },
      action: { type: 'prompt', prompt: 'Summarise my week and what is open for next week.' },
      enabled: false,
      next_run_at: null,
    }),
    base({
      id: 'sch_slack',
      name: 'Slack sync',
      owner: 'app',
      app_id: 'com.slack',
      spec: { kind: 'interval', every: '15m', daily_window: ['07:00', '23:00'] },
      action: { type: 'app_cycle', connection_id: 'con_slack_work' },
      next_run_at: now + 9 * 60_000,
      last_run_at: now - 6 * 60_000,
      last_status: 'error',
    }),
    base({
      id: 'sch_map',
      name: 'Map rebuild',
      owner: 'system',
      spec: { kind: 'interval', every: '6h' },
      action: { type: 'job', job: 'map.rebuild' },
      next_run_at: now + 2 * 3_600_000,
      last_run_at: now - 4 * 3_600_000,
      last_status: 'ok',
    }),
  ];
}

// --- account ---------------------------------------------------------------------------------------

export function seedDevices(now: number): Device[] {
  return [
    {
      id: 'dev_mock',
      name: 'Playwright',
      user_agent: 'Mozilla/5.0',
      has_push: false,
      notify: true,
      created_at: now - DAY,
      last_seen_at: now,
    },
    {
      id: 'dev_iphone',
      name: 'Sam’s iPhone',
      user_agent: 'Mozilla/5.0 (iPhone)',
      has_push: true,
      notify: true,
      created_at: now - 90 * DAY,
      last_seen_at: now - 3_600_000,
    },
    {
      id: 'dev_ipad',
      name: 'Kitchen iPad',
      user_agent: 'Mozilla/5.0 (iPad)',
      has_push: true,
      notify: false,
      created_at: now - 60 * DAY,
      last_seen_at: now - 2 * DAY,
    },
  ];
}

export function seedPasskeys(now: number): Passkey[] {
  return [
    {
      id: 'pk_iphone',
      label: 'Sam’s iPhone',
      device_id: 'dev_iphone',
      created_at: now - 90 * DAY,
      last_used_at: now - DAY,
    },
  ];
}

export function seedApiKeys(now: number): ApiKey[] {
  return [
    {
      id: 'key_shortcuts',
      label: 'iOS Shortcuts',
      scopes: ['shortcuts'],
      prefix: 'ot_sk_4f2a',
      created_at: now - 30 * DAY,
      last_used_at: now - DAY,
      revoked_at: null,
    },
  ];
}

// --- dream -------------------------------------------------------------------------------------------

export function seedAdapters(now: number): Adapter[] {
  const a = (id: string, status: Adapter['status'], days: number, loss: number): Adapter => ({
    id,
    dream_id: `drm_${id}`,
    parent_id: null,
    base_model: 'qwen4-35b-a3b',
    rank: 16,
    path: `/var/lib/opentruffle/adapters/${id}`,
    status,
    metrics: { train_loss: loss, steps: 400 },
    created_at: now - days * DAY,
    promoted_at: status === 'active' || status === 'previous' ? now - days * DAY : null,
  });
  return [a('ad_3', 'active', 1, 0.412), a('ad_2', 'previous', 3, 0.455), a('ad_1', 'retired', 9, 0.51)];
}
