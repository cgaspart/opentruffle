import { describe, expect, it } from 'vitest';
import {
  ActionNodeData,
  App,
  BrowserProfiles,
  CatalogEntry,
  CONTEXT_PURPOSES,
  ContextItemNodeData,
  EVENT_PAYLOADS,
  FeedsRecentArgs,
  hasUnofficialCategory,
  LongJob,
  LongJobCreate,
  LongJobsQuery,
  longJobOpen,
  MapItem,
  MapItemType,
  MEETING_START_PARAMS,
  MoodboardCreate,
  meetingStartHref,
  OtConfig,
  parseMeetingStart,
  routes,
  SiteGrantRequest,
  StorageStatus,
  SystemStatus,
  Thread,
  UpdateInfo,
  UserActionData,
  userActionRequestOf,
} from '../src/index.js';

/** Wave-6 extras folded into the shared contracts (docs/contracts-changelog.md, contracts-2). */

const key = (k: string) => k as keyof typeof routes;

describe('wave-6 routes are in the table', () => {
  it.each([
    'GET /long-jobs',
    'POST /long-jobs',
    'GET /long-jobs/:id',
    'POST /long-jobs/:id/cancel',
    'GET /tools/icons',
    'GET /sandbox/tools',
    'GET /sandbox/tools/:name',
    'PATCH /sandbox/tools/:name',
    'DELETE /sandbox/tools/:name',
    'GET /sandbox/skills',
    'GET /browser/profiles',
    'DELETE /browser/profiles/:profile',
    'PUT /browser/profiles/:profile/sites',
    'DELETE /browser/profiles/:profile/sites/:site',
    'POST /apps/update',
    'GET /apps/:id/update',
    'POST /system/updates/check',
    'POST /system/updates/download',
    'GET /system/storage',
    'GET /apps/data',
    'DELETE /apps/:id/data',
    'DELETE /connections/:id/data',
    'POST /map/moodboards',
    'GET /map/moodboards',
    'GET /map/moodboards/:id',
    'DELETE /map/moodboards/:id',
    'GET /oauth/client-metadata.json',
    'POST /threads/:id/interrupt',
  ])('%s', (k) => {
    const r = routes[key(k)];
    expect(r).toBeDefined();
    expect(`${r.method} ${r.path}`).toBe(k);
  });

  it('serves the OAuth client metadata document without a session; the rest need one', () => {
    expect(routes['GET /oauth/client-metadata.json'].auth).toBe('none');
    expect(routes['GET /system/storage'].auth).toBe('session');
    expect(routes['POST /long-jobs'].status).toBe(202);
    expect(routes['POST /map/moodboards'].status).toBe(201);
  });

  it('types hide, restore and read as { thread }, read with an optional node id', () => {
    const thread = {
      id: 3,
      kind: 'main',
      title: null,
      parent_thread_id: null,
      parent_node_id: null,
      card_id: null,
      hidden: false,
      last_read_node_id: 9,
      latest_node_id: 9,
      unread_count: 0,
      slot_hint: null,
      has_unread: false,
      thread_kind: 'NODE',
      created_at: 1,
      updated_at: 2,
    };
    for (const k of ['POST /threads/:id/hide', 'POST /threads/:id/restore', 'POST /threads/:id/read'] as const) {
      expect(routes[k].response.parse({ thread }).thread).toMatchObject({ has_unread: false, thread_kind: 'NODE' });
      expect(routes[k].response.safeParse({ ok: true }).success).toBe(false);
    }
    expect(routes['POST /threads/:id/read'].body.parse({})).toEqual({});
    expect(routes['POST /threads/:id/read'].body.parse({ node_id: 4 })).toEqual({ node_id: 4 });
    expect(Thread.safeParse({ ...thread, thread_kind: 'OTHER' }).success).toBe(false);
  });
});

describe('schemas keep the fields producers send', () => {
  it('UpdateInfo keeps the download state', () => {
    const u = UpdateInfo.parse({
      current: '0.1.0',
      latest: '0.2.0',
      available: true,
      downloaded: false,
      notes: null,
      checked_at: 5,
      enabled: true,
      downloading: true,
      downloading_version: '0.2.0',
      download_error: null,
      can_download: true,
      apply_after_download: true,
    });
    expect(u).toMatchObject({ downloading: true, downloading_version: '0.2.0', apply_after_download: true });
  });

  it('StorageStatus and the system status long-context field', () => {
    expect(StorageStatus.parse({ path: '/d', total_bytes: 10, free_bytes: 4, used_bytes: 6, level: 'ok' }).level).toBe(
      'ok',
    );
    expect(SystemStatus.shape.long_context.safeParse(undefined).success).toBe(true);
    expect(
      SystemStatus.shape.long_context.parse({
        available: false,
        reason: 'turbo profile',
        active: false,
        max_tokens: 1_048_576,
        slot_tokens: 131_072,
      }),
    ).toMatchObject({ available: false, reason: 'turbo profile' });
  });

  it('map items carry the new types and a mime', () => {
    for (const t of ['moodboard', 'table', 'video']) expect(MapItemType.parse(t)).toBe(t);
    const item = MapItem.parse({
      id: 'att:1',
      item_type: 'video',
      item_id: 'a'.repeat(64),
      title: 'clip.mp4',
      preview: null,
      thumb_id: null,
      mime: 'video/mp4',
      occurred_at: null,
      x: null,
      y: null,
      z: null,
      cluster_path: null,
      epoch: 1,
    });
    expect(item.mime).toBe('video/mp4');
    expect(MoodboardCreate.safeParse({}).success).toBe(false);
    expect(MoodboardCreate.safeParse({ query: 'autumn coats' }).success).toBe(true);
  });

  it('apps and catalog entries say whether they are unofficial', () => {
    expect(hasUnofficialCategory(['Social', ' Unofficial '])).toBe(true);
    expect(hasUnofficialCategory(['finance'])).toBe(false);
    expect(hasUnofficialCategory(undefined)).toBe(false);
    expect(CatalogEntry.shape.unofficial.parse(true)).toBe(true);
    expect(App.shape.unofficial.parse(undefined)).toBeUndefined();
  });

  it('browser profiles default their access list; a site grant is bounded', () => {
    expect(BrowserProfiles.parse({ profiles: [] })).toMatchObject({ profiles: [], access: [] });
    expect(SiteGrantRequest.safeParse({ site: '' }).success).toBe(false);
    expect(SiteGrantRequest.safeParse({ site: 'x'.repeat(2049) }).success).toBe(false);
  });
});

describe('long jobs', () => {
  it('needs material to read, and coerces the list query', () => {
    expect(LongJobCreate.safeParse({ instruction: 'Summarise', attachment_ids: [] }).success).toBe(false);
    expect(LongJobsQuery.parse({ limit: '10', thread_id: '3' })).toEqual({ limit: 10, thread_id: 3 });
    expect(CONTEXT_PURPOSES).toContain('long_job');
    expect(
      ContextItemNodeData.parse({ purpose: 'long_job', long_job_id: 'J1', title: 'Book', status: 'done' }),
    ).toMatchObject({ long_job_id: 'J1', status: 'done' });
    const job = LongJob.parse({
      id: 'J1',
      thread_id: 0,
      run_id: null,
      title: 'Book',
      instruction: 'Where is it set?',
      sources: { attachment_ids: ['a'.repeat(64)], history: null },
      status: 'waiting',
      mode: null,
      input_tokens: null,
      output_tokens: null,
      result_node_id: null,
      error: null,
      retry_at: null,
      created_at: 1,
      started_at: null,
      ended_at: null,
    });
    expect(longJobOpen(job)).toBe(true);
    expect(longJobOpen({ ...job, status: 'done' })).toBe(false);
  });
});

describe('setup and sign-in prompts', () => {
  const request = {
    type: 'oauth',
    app_id: 'com.notion',
    app_name: 'Notion',
    connection_id: 'con_1',
    title: 'Sign in to Notion',
  };

  it('reads a request from a tool result and stores it on the action node', () => {
    expect(userActionRequestOf({ user_action: request })).toMatchObject({
      ...request,
      install_session_id: null,
      prompt_type: null,
    });
    expect(userActionRequestOf({ user_action: { ...request, type: 'teleport' } })).toBeNull();
    expect(userActionRequestOf(null)).toBeNull();
    expect(userActionRequestOf([])).toBeNull();
    const data = ActionNodeData.parse({ label: 'Notion', status: 'ok', user_action: { ...request, state: 'pending' } });
    expect(data.user_action?.state).toBe('pending');
    expect(UserActionData.safeParse({ ...request, state: 'weird' }).success).toBe(false);
  });
});

describe('events', () => {
  it('app.updated, app.reconnected and app.install_ended', () => {
    expect(EVENT_PAYLOADS['app.updated'].parse({ app_id: 'a', from_version: '1.0.0', version: '1.1.0' })).toEqual({
      app_id: 'a',
      from_version: '1.0.0',
      version: '1.1.0',
    });
    expect(EVENT_PAYLOADS['app.reconnected'].parse({ app_id: 'a', connection_id: 'c' }).connection_id).toBe('c');
    const ended = EVENT_PAYLOADS['app.install_ended'];
    expect(
      ended.parse({ session_id: 's', app_id: 'a', connection_id: null, status: 'cancelled', error: null }).status,
    ).toBe('cancelled');
    expect(
      ended.safeParse({ session_id: 's', app_id: 'a', connection_id: null, status: 'done', error: null }).success,
    ).toBe(false);
  });
});

describe('feeds, meetings and config', () => {
  it('feeds_recent args default and bound', () => {
    expect(FeedsRecentArgs.parse({})).toEqual({ hours: 24, max_per_feed: 10 });
    expect(FeedsRecentArgs.safeParse({ hours: 337 }).success).toBe(false);
  });

  it('builds and reads the meeting-start link', () => {
    const href = meetingStartHref({ mode: 'online', title: 'Weekly sync', calendar_event_id: 'ev 1' });
    expect(href).toBe('/?meeting=start&mode=online&title=Weekly+sync&calendar_event_id=ev+1');
    const search = Object.fromEntries(new URLSearchParams(href.slice(2)));
    expect(Object.keys(search)).toEqual([...MEETING_START_PARAMS]);
    expect(parseMeetingStart(search)).toEqual({ mode: 'online', title: 'Weekly sync', calendar_event_id: 'ev 1' });
    expect(parseMeetingStart({ meeting: 'start', mode: 'odd' })).toEqual({ mode: 'in_person' });
    expect(parseMeetingStart({ meeting: 'stop' })).toBeNull();
    expect(parseMeetingStart({ meeting: 'start', title: 'x'.repeat(300) })?.title).toHaveLength(200);
  });

  it('accepts auto, on, off or an https URL for server.oauth_client_metadata', () => {
    expect(OtConfig.parse({}).server.oauth_client_metadata).toBeUndefined();
    for (const v of ['auto', 'ON', 'off', 'https://example.test/meta.json']) {
      expect(OtConfig.parse({ server: { oauth_client_metadata: v } }).server.oauth_client_metadata).toBe(v);
    }
    for (const v of ['maybe', 'http://example.test/meta.json']) {
      expect(OtConfig.safeParse({ server: { oauth_client_metadata: v } }).success).toBe(false);
    }
  });
});
