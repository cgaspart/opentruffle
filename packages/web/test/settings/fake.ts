import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  Adapter,
  AirgapVerify,
  ApiKey,
  App,
  CatalogEntry,
  Connection,
  Device,
  DreamStatus,
  Entity,
  EntityLink,
  GlobalPermissionSetting,
  Insight,
  InstallPrompt,
  InstallSession,
  Memory,
  Passkey,
  ProfileEntry,
  RemoteStatus,
  Schedule,
  Settings,
  SystemStatus,
  UpdateInfo,
  UserTool,
} from '@opentruffle/shared';
import { MockBackend, type MockOptions } from '../mock/server.ts';
import {
  appOf,
  connectionOf,
  defaultSettings,
  dreamSettingsOf,
  type FakeProfileAccess,
  freshSettings,
  seedAdapters,
  seedApiKeys,
  seedApps,
  seedBrowserProfiles,
  seedCatalog,
  seedDevices,
  seedEntities,
  seedInsights,
  seedMemories,
  seedPasskeys,
  seedProfile,
  seedSchedules,
  seedSkills,
  seedUnofficialEntry,
  seedUserTools,
  USER_TOOL_CODE,
} from './fake-data.ts';

/**
 * The fake backend for Settings and onboarding (chunk 13e). It extends the shared PWA fake
 * (test/mock/server.ts) with the routes those screens use: setup, settings, memory with
 * bi-temporal history, apps and scripted install sessions, permissions, schedules, devices,
 * passkeys, API keys, Dream, and the system routes. Unknown routes fall through to the base.
 *
 * Extra control endpoints (beside the base `/__mock/*`):
 * - `POST /__fake/reset {fresh?}`: reset everything; `fresh` makes it a brand-new box.
 * - `POST /__fake/remote-login`: finish the pending Tailscale sign-in.
 * - `POST /__fake/updates {…}`: patch the release-update state (e.g. a `last_result`, `can_download`).
 *
 * The §1.7 routes are faked too (all in the shared route table): `POST /system/updates/check`,
 * `POST /system/updates/download`, `GET /system/storage`, `GET /apps/data`,
 * `DELETE /connections/:id/data` and `DELETE /apps/:id/data`.
 * - `GET  /__fake/oauth/:session`: the "provider" page an OAuth install opens; visiting it signs in.
 * - `GET  /__fake/state`: the fake's state, for assertions.
 */

type Handler = (c: Ctx) => void | Promise<void>;

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  m: RegExpExecArray;
  body: Record<string, unknown>;
}

interface ScriptedSession {
  session: InstallSession;
  /** Prompts still to show, in order. */
  steps: InstallPrompt[];
  /** `GET`s left while `running` before the next step appears. */
  runningPolls: number;
  /** For device codes: polls until the code counts as approved. */
  approvePolls: number;
  kind: 'install' | 'connection' | 'reconnect';
  appName: string;
  label: string;
  answers: Record<string, unknown>[];
}

interface State {
  settings: Settings;
  memories: Memory[];
  profile: ProfileEntry[];
  insights: Insight[];
  entities: Entity[];
  links: EntityLink[];
  apps: App[];
  connections: Connection[];
  catalog: CatalogEntry[];
  installs: Map<string, ScriptedSession>;
  schedules: Schedule[];
  userTools: UserTool[];
  skills: ReturnType<typeof seedSkills>;
  browserProfiles: FakeProfileAccess[];
  devices: Device[];
  passkeys: Passkey[];
  apiKeys: ApiKey[];
  adapters: Adapter[];
  activeAdapter: string | null;
  profileName: SystemStatus['profile'];
  remote: RemoteStatus;
  remotePolls: number;
  updates: FakeUpdates;
  /** GETs of /system/updates left before a running download finishes. */
  downloadPolls: number;
  /** What each source brought in (context items), removed sources included. */
  context: FakeContextSource[];
  exports: Map<string, Buffer>;
  seq: number;
}

type FakeUpdates = UpdateInfo & {
  downloading: boolean;
  downloading_version: string | null;
  download_error: string | null;
  can_download: boolean;
  apply_after_download: boolean;
  /** The update unit was started (what "Install" does on the box). */
  applied: boolean;
};

interface FakeContextSource {
  app_id: string;
  app_name: string;
  connection_id: string | null;
  items: number;
  last_at: number;
}

/** SHA-256 the fake reports for its CA (what Settings → Remote shows next to the download). */
export const FAKE_CA_SHA256 = '3f8a0c5e9d1b7a2c4e6f8091a3b5c7d9e1f3a5b7c9d1e3f5a7b9c1d3e5f7a9b1';

const DAY = 86_400_000;
const SILENT_WAV = Buffer.from('UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=', 'base64');
const CA_PEM = `-----BEGIN CERTIFICATE-----
MIIBszCCAVmgAwIBAgIUb3BlbnRydWZmbGUtZmFrZS1jYTAKBggqhkjOPQQDAjAf
MR0wGwYDVQQDDBRvcGVudHJ1ZmZsZSBsb2NhbCBDQTAeFw0yNjAxMDEwMDAwMDBa
-----END CERTIFICATE-----
`;

function freshState(fresh: boolean): State {
  const now = Date.now();
  const apps = seedApps(now);
  const ents = seedEntities(now);
  return {
    settings: fresh ? freshSettings() : defaultSettings(),
    memories: fresh ? [] : seedMemories(now),
    profile: fresh ? [] : seedProfile(now),
    insights: fresh ? [] : seedInsights(now),
    entities: fresh ? [] : ents.entities,
    links: fresh ? [] : ents.links,
    apps: fresh ? [] : apps.apps,
    connections: fresh ? [] : apps.connections,
    catalog: fresh ? seedCatalog() : [...seedCatalog(), seedUnofficialEntry()],
    installs: new Map(),
    schedules: fresh ? [] : seedSchedules(now),
    userTools: fresh ? [] : seedUserTools(now),
    skills: seedSkills(),
    browserProfiles: fresh ? [] : seedBrowserProfiles(now),
    devices: fresh ? [] : seedDevices(now),
    passkeys: fresh ? [] : seedPasskeys(now),
    apiKeys: fresh ? [] : seedApiKeys(now),
    adapters: fresh ? [] : seedAdapters(now),
    activeAdapter: fresh ? null : 'ad_3',
    profileName: 'standard',
    remote: {
      on: false,
      tailscale: 'stopped',
      url: null,
      login_url: null,
      lan_url: 'https://opentruffle.local:7443',
      lan_ca_sha256: FAKE_CA_SHA256,
    },
    remotePolls: 0,
    updates: {
      current: '0.1.0',
      latest: '0.2.0',
      available: true,
      downloaded: false,
      notes: '- Faster prompt reading\n- Calendar app fixes',
      checked_at: now - 3_600_000,
      enabled: !fresh,
      last_result: null,
      downloading: false,
      downloading_version: null,
      download_error: null,
      can_download: true,
      apply_after_download: false,
      applied: false,
    },
    downloadPolls: 0,
    context: fresh
      ? []
      : [
          {
            app_id: 'com.google.calendar',
            app_name: 'Google Calendar',
            connection_id: 'con_cal',
            items: 34,
            last_at: now - 3_600_000,
          },
          {
            app_id: 'com.slack',
            app_name: 'Slack',
            connection_id: 'con_slack_work',
            items: 128,
            last_at: now - 600_000,
          },
          { app_id: 'com.slack', app_name: 'Slack', connection_id: 'con_slack_club', items: 9, last_at: now - 9 * DAY },
          // Left behind by a Gmail account removed without deleting its data.
          {
            app_id: 'com.google.gmail',
            app_name: 'Gmail',
            connection_id: 'con_gmail_old',
            items: 52,
            last_at: now - 20 * DAY,
          },
        ],
    exports: new Map(),
    seq: 0,
  };
}

const isHead = (m: Memory) => m.superseded_by === null && m.retired_at === null;

export class SettingsBackend extends MockBackend {
  st: State = freshState(false);
  private routes: [string, RegExp, Handler][] = [];

  constructor(opts: MockOptions = {}) {
    super(opts);
    this.routes = this.table();
  }

  /** False: the box has no journal (no systemd), and `GET /system/logs` answers 501 like the box. */
  private journal = true;
  /** True: sensitive routes answer 403 `reauth_required` until the next successful login. */
  private requireReauth = false;
  /** Optional override for `GET /system/status` throughput readings. */
  private tokSOverride: { prefill: number | null; decode: number | null } | null = null;

  override reset(): void {
    super.reset();
    this.st = freshState(false);
    this.journal = true;
    this.requireReauth = false;
    this.tokSOverride = null;
  }

  /** A brand-new box: not set up, nothing connected. */
  resetFresh(): void {
    this.reset();
    this.setupComplete = false;
    this.st = freshState(true);
  }

  private id(prefix: string): string {
    this.st.seq += 1;
    return `${prefix}_${this.st.seq}_${randomUUID().slice(0, 6)}`;
  }

  override async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fake');
    const method = req.method ?? 'GET';
    if (url.pathname.startsWith('/__fake/')) return this.fakeControl(req, res, url);
    if (!url.pathname.startsWith('/api/')) return super.handle(req, res);
    const api = url.pathname.slice(4);
    if (method === 'POST' && api === '/auth/login') {
      const origEnd = res.end.bind(res);
      res.end = ((...args: Parameters<typeof res.end>) => {
        if (res.statusCode >= 200 && res.statusCode < 300) this.requireReauth = false;
        return origEnd(...args);
      }) as typeof res.end;
    }
    if (method === 'POST' && api === '/auth/passkey/login/verify') {
      const origEnd = res.end.bind(res);
      res.end = ((...args: Parameters<typeof res.end>) => {
        if (res.statusCode >= 200 && res.statusCode < 300) this.requireReauth = false;
        return origEnd(...args);
      }) as typeof res.end;
    }
    for (const [verb, re, fn] of this.routes) {
      if (verb !== method) continue;
      const m = re.exec(api);
      if (!m) continue;
      let body: Record<string, unknown> = {};
      const ctype = req.headers['content-type'] ?? null;
      if (method !== 'GET' && method !== 'DELETE') {
        const raw = await this.readBody(req);
        if (raw.length && ctype?.includes('json')) body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      }
      this.requests.push({ method, path: url.pathname, body, contentType: ctype });
      const open = api === '/auth/setup';
      if (!open && !this.session(req)) return this.err(res, 401, 'unauthorized', 'Sign in to continue.');
      return fn({ req, res, url, m, body });
    }
    return super.handle(req, res);
  }

  // ---------------------------------------------------------------------------------------------
  // Route table
  // ---------------------------------------------------------------------------------------------

  private table(): [string, RegExp, Handler][] {
    const r = (verb: string, path: string, fn: Handler): [string, RegExp, Handler] => [
      verb,
      new RegExp(`^${path.replace(/:[a-z_]+/g, '([^/]+)')}$`),
      fn,
    ];
    return [
      // ---- setup and account ----
      r('POST', '/auth/setup', (c) => this.setup(c)),
      r('POST', '/auth/passphrase', ({ res, body }) => {
        // 403, not 401: the session is fine, only the form is wrong (a 401 would sign the device out).
        if (body.current !== this.passphrase)
          return this.err(res, 403, 'bad_credentials', 'The current passphrase is wrong.');
        if (typeof body.new !== 'string' || body.new.length < 10)
          return this.err(res, 400, 'bad_request', 'Use at least 10 characters.');
        this.passphrase = body.new;
        this.json(res, 200, { ok: true });
      }),
      r('POST', '/auth/recovery-codes', ({ res }) => {
        if (this.requireReauth) {
          return this.err(res, 403, 'reauth_required', 'sign in again (passphrase or passkey) to do this');
        }
        this.recoveryCodes = this.newCodes('RN');
        this.json(res, 200, { recovery_codes: this.recoveryCodes });
      }),
      r('GET', '/auth/passkeys', ({ res }) => this.json(res, 200, { passkeys: this.st.passkeys })),
      r('DELETE', '/auth/passkeys/:id', ({ res, m }) => {
        this.st.passkeys = this.st.passkeys.filter((p) => p.id !== m[1]);
        this.json(res, 200, { ok: true });
      }),
      r('POST', '/auth/passkey/register/options', ({ req, res }) => {
        if (this.requireReauth) {
          return this.err(res, 403, 'reauth_required', 'sign in again (passphrase or passkey) to do this');
        }
        const host = (req.headers.host ?? 'localhost').split(':')[0];
        this.json(res, 200, {
          challenge: Buffer.from(randomUUID()).toString('base64url'),
          rp: { id: host, name: 'opentruffle' },
          user: {
            id: Buffer.from('owner').toString('base64url'),
            name: 'owner',
            displayName: this.st.settings.user_name || 'Owner',
          },
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
          ],
          timeout: 60_000,
          attestation: 'none',
          authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
        });
      }),
      r('POST', '/auth/passkey/register/verify', ({ res, body }) => {
        if (this.requireReauth) {
          return this.err(res, 403, 'reauth_required', 'sign in again (passphrase or passkey) to do this');
        }
        const resp = body.response as { id?: string; response?: { clientDataJSON?: string } } | undefined;
        if (!resp?.id || !resp.response?.clientDataJSON)
          return this.err(res, 400, 'bad_request', 'Malformed passkey response.');
        this.st.passkeys.push({
          id: this.id('pk'),
          label: typeof body.label === 'string' ? body.label : null,
          device_id: 'dev_mock',
          created_at: Date.now(),
          last_used_at: null,
        });
        this.json(res, 200, { verified: true, credential_id: resp.id });
      }),
      r('GET', '/devices', ({ res }) =>
        this.json(res, 200, { devices: this.st.devices.map((d) => ({ ...d, current: d.id === 'dev_mock' })) }),
      ),
      r('PATCH', '/devices/:id', ({ res, m, body }) => {
        const d = this.st.devices.find((x) => x.id === m[1]);
        if (!d) return this.err(res, 404, 'not_found', 'No such device.');
        if (typeof body.name === 'string') d.name = body.name;
        if (typeof body.notify === 'boolean') d.notify = body.notify;
        this.json(res, 200, { ...d, current: d.id === 'dev_mock' });
      }),
      r('DELETE', '/devices/:id', ({ res, m }) => {
        this.st.devices = this.st.devices.filter((d) => d.id !== m[1]);
        this.json(res, 200, { ok: true });
      }),
      r('POST', '/devices/:id/push', ({ res, m }) => {
        // Like the box: the subscription is stored, `notify` is left as it was.
        const d = this.ensureDevice(m[1]!);
        d.has_push = true;
        this.json(res, 200, { ...d, current: d.id === 'dev_mock' });
      }),
      // Like the box: signing a device out forgets its push subscription.
      r('POST', '/auth/logout', ({ req, res }) => {
        for (const d of this.st.devices) if (d.id === 'dev_mock') d.has_push = false;
        const s = this.session(req);
        if (s) this.sessions.delete(s);
        this.json(res, 200, { ok: true }, { 'set-cookie': 'ot_session=; Path=/; Max-Age=0' });
      }),
      r('GET', '/push/vapid', ({ res }) =>
        this.json(res, 200, {
          public_key: 'BAfakevapidpublickeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        }),
      ),
      r('GET', '/api-keys', ({ res }) => this.json(res, 200, { keys: this.st.apiKeys })),
      r('POST', '/api-keys', ({ res, body }) => {
        if (this.requireReauth) {
          return this.err(res, 403, 'reauth_required', 'sign in again (passphrase or passkey) to do this');
        }
        const k: ApiKey = {
          id: this.id('key'),
          label: String(body.label ?? 'key'),
          scopes: (body.scopes as ApiKey['scopes']) ?? ['api'],
          prefix: `ot_sk_${randomUUID().slice(0, 4)}`,
          created_at: Date.now(),
          last_used_at: null,
          revoked_at: null,
        };
        this.st.apiKeys.push(k);
        this.json(res, 201, { ...k, key: `${k.prefix}${randomUUID().replace(/-/g, '')}` });
      }),
      r('DELETE', '/api-keys/:id', ({ res, m }) => {
        const k = this.st.apiKeys.find((x) => x.id === m[1]);
        if (k) k.revoked_at = Date.now();
        this.json(res, 200, { ok: true });
      }),

      // ---- settings ----
      r('GET', '/settings', ({ res }) => this.json(res, 200, this.st.settings)),
      r('PUT', '/settings', ({ res, body }) => {
        this.st.settings = { ...this.st.settings, ...(body as Partial<Settings>) };
        if ('custom_instructions' in body)
          this.emit('memory.changed', { entity: 'custom_instructions', op: 'update', id: null });
        this.json(res, 200, this.st.settings);
      }),

      // ---- memory ----
      r('GET', '/memory/items', (c) => this.listMemories(c)),
      r('GET', '/memory/items/:id', ({ res, m }) => {
        const x = this.st.memories.find((i) => i.id === m[1]);
        return x ? this.json(res, 200, x) : this.err(res, 404, 'not_found', 'No such memory.');
      }),
      r('POST', '/memory/items', ({ res, body }) => {
        const now = Date.now();
        const item: Memory = {
          id: this.id('mem'),
          kind: (body.kind as Memory['kind']) ?? 'fact',
          text: String(body.text ?? ''),
          tags: (body.tags as string[]) ?? [],
          entity_ids: (body.entity_ids as string[]) ?? [],
          importance: typeof body.importance === 'number' ? body.importance : 0.5,
          confidence: 1,
          trust: 'user',
          valid_from: typeof body.valid_from === 'number' ? body.valid_from : null,
          valid_to: typeof body.valid_to === 'number' ? body.valid_to : null,
          source_node_ids: [],
          superseded_by: null,
          retired_at: null,
          retire_reason: null,
          created_by: 'user',
          created_at: now,
          updated_at: now,
        };
        if (!item.text.trim()) return this.err(res, 400, 'bad_request', 'text is required');
        this.st.memories.push(item);
        this.json(res, 201, item);
      }),
      r('PATCH', '/memory/items/:id', (c) => this.patchMemory(c)),
      r('DELETE', '/memory/items/:id', ({ res, m }) => {
        const chain = this.chainOf(m[1]!);
        if (chain.size === 0) return this.err(res, 404, 'not_found', 'No such memory.');
        this.st.memories = this.st.memories.filter((x) => !chain.has(x.id));
        this.json(res, 200, { ok: true });
      }),
      r('GET', '/memory/tags', ({ res, url }) => {
        const prefix = (url.searchParams.get('prefix') ?? '').toLowerCase();
        const counts = new Map<string, number>();
        for (const x of this.st.memories.filter(isHead))
          for (const t of x.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
        const tags = [...counts]
          .filter(([t]) => t.startsWith(prefix))
          .map(([tag, count]) => ({ tag, count }))
          .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
        this.json(res, 200, { tags });
      }),
      r('GET', '/memory/profile', ({ res }) =>
        this.json(res, 200, { entries: this.st.profile.filter((p) => p.retired_at === null && !p.superseded_by) }),
      ),
      r('POST', '/memory/profile', ({ res, body }) => {
        const now = Date.now();
        const e: ProfileEntry = {
          id: this.id('prof'),
          key: String(body.key ?? ''),
          value: String(body.value ?? ''),
          source_node_ids: [],
          valid_from: now,
          valid_to: null,
          superseded_by: null,
          trust: 'user',
          created_at: now,
          updated_at: now,
          retired_at: null,
        };
        this.st.profile.push(e);
        this.json(res, 201, e);
      }),
      r('PATCH', '/memory/profile/:id', ({ res, m, body }) => {
        const e = this.st.profile.find((p) => p.id === m[1]);
        if (!e) return this.err(res, 404, 'not_found', 'No such entry.');
        if (typeof body.key === 'string') e.key = body.key;
        if (typeof body.value === 'string') e.value = body.value;
        e.updated_at = Date.now();
        this.json(res, 200, e);
      }),
      r('DELETE', '/memory/profile/:id', ({ res, m }) => {
        this.st.profile = this.st.profile.filter((p) => p.id !== m[1]);
        this.json(res, 200, { ok: true });
      }),
      r('GET', '/memory/insights', ({ res, url }) => {
        const scope = url.searchParams.get('scope');
        const retired = url.searchParams.get('include_retired') === 'true';
        const insights = this.st.insights.filter(
          (i) => (!scope || i.scope === scope) && (retired || i.retired_at === null),
        );
        this.json(res, 200, { insights });
      }),
      r('PATCH', '/memory/insights/:id', ({ res, m, body }) => {
        const i = this.st.insights.find((x) => x.id === m[1]);
        if (!i) return this.err(res, 404, 'not_found', 'No such insight.');
        if (typeof body.text === 'string') i.text = body.text;
        if (typeof body.scope === 'string') i.scope = body.scope as Insight['scope'];
        if ('scope_ref' in body) i.scope_ref = (body.scope_ref as string | null) ?? null;
        i.updated_at = Date.now();
        this.json(res, 200, i);
      }),
      r('DELETE', '/memory/insights/:id', ({ res, m }) => {
        const i = this.st.insights.find((x) => x.id === m[1]);
        if (i) i.retired_at = Date.now();
        this.json(res, 200, { ok: true });
      }),
      r('GET', '/memory/custom-instructions', ({ res }) =>
        this.json(res, 200, { text: this.st.settings.custom_instructions }),
      ),
      r('PUT', '/memory/custom-instructions', ({ res, body }) => {
        this.st.settings.custom_instructions = String(body.text ?? '');
        this.json(res, 200, { text: this.st.settings.custom_instructions });
      }),
      r('GET', '/memory/entities', ({ res, url }) => {
        const q = (url.searchParams.get('q') ?? '').toLowerCase();
        const kind = url.searchParams.get('kind');
        const entities = this.st.entities.filter(
          (e) =>
            (!kind || e.kind === kind) &&
            (!q || e.name.toLowerCase().includes(q) || e.aliases.some((a) => a.toLowerCase().includes(q))),
        );
        this.json(res, 200, { entities });
      }),
      r('GET', '/memory/entities/:id', ({ res, m }) => {
        const e = this.st.entities.find((x) => x.id === m[1]);
        if (!e) return this.err(res, 404, 'not_found', 'No such entity.');
        const links = this.st.links.filter((l) => l.entity_id === e.id);
        const memories = this.st.memories.filter((x) => x.entity_ids.includes(e.id));
        this.json(res, 200, { ...e, links, memories });
      }),

      // ---- apps ----
      r('GET', '/apps/catalog', ({ res, url }) => {
        const q = (url.searchParams.get('q') ?? '').toLowerCase();
        const installed = new Set(this.st.apps.map((a) => a.id));
        const apps = this.st.catalog
          .filter((e) => !q || `${e.name} ${e.description}`.toLowerCase().includes(q))
          .map((e) => ({ ...e, installed: installed.has(e.bundle_id) }));
        this.json(res, 200, { apps });
      }),
      r('GET', '/apps', ({ res }) =>
        this.json(res, 200, {
          apps: this.st.apps.map((a) => ({
            ...a,
            connection_count: this.st.connections.filter((c) => c.app_id === a.id).length,
          })),
        }),
      ),
      r('POST', '/apps/install', ({ req, res, body }) => {
        const source = String(body.source ?? '');
        if (!source) return this.err(res, 400, 'bad_request', 'source is required');
        const entry = this.st.catalog.find((e) => e.bundle_id === source);
        const kind = String(body.kind ?? (entry ? 'catalog' : 'remote_mcp'));
        if (kind === 'catalog' && !entry) return this.err(res, 404, 'not_found', `No app ${source} in the catalog.`);
        if (entry && this.st.apps.some((a) => a.id === entry.bundle_id))
          return this.err(res, 409, 'already_installed', `${entry.name} is already installed.`);
        const appId = entry?.bundle_id ?? this.appIdFromSource(source);
        const name = entry?.name ?? this.nameFromSource(source);
        const s = this.startInstall(
          'install',
          appId,
          name,
          String(body.label ?? 'default'),
          this.scriptFor(appId, req),
        );
        this.json(res, 201, s.session);
      }),
      r('GET', '/apps/install/:session', ({ res, m }) => {
        const s = this.st.installs.get(m[1]!);
        if (!s) return this.err(res, 404, 'not_found', 'No such install session.');
        this.advanceOnPoll(s);
        this.json(res, 200, s.session);
      }),
      r('DELETE', '/apps/install/:session', ({ res, m }) => {
        const s = this.st.installs.get(m[1]!);
        if (s && (s.session.status === 'awaiting_user' || s.session.status === 'running')) {
          s.session = { ...s.session, status: 'cancelled', prompt: null };
        }
        this.json(res, 200, { ok: true });
      }),
      r('POST', '/apps/install/:session/step', ({ res, m, body }) => {
        const s = this.st.installs.get(m[1]!);
        if (!s) return this.err(res, 404, 'not_found', 'No such install session.');
        if (s.session.status !== 'awaiting_user')
          return this.err(res, 409, 'not_waiting', 'This step is not waiting for input.');
        const answers = (body.answers ?? {}) as Record<string, unknown>;
        const p = s.session.prompt;
        if (p?.type === 'form') {
          const missing = p.fields.find((f) => !f.optional && !String(answers[f.id] ?? '').trim());
          if (missing) {
            s.session = { ...s.session, error: `${missing.label} is required.` };
            return this.json(res, 200, s.session);
          }
        }
        if (p?.type === 'files') {
          const files = answers[p.id];
          if (!Array.isArray(files) || files.length === 0)
            return this.err(res, 400, 'bad_request', 'Upload at least one file.');
        }
        s.answers.push(answers);
        s.session = { ...s.session, error: null };
        this.advance(s, 1);
        this.json(res, 200, s.session);
      }),
      // Redeploys (package routes of @opentruffle/apps, outside the shared table).
      r('GET', '/apps/:id/update', ({ res, m }) => {
        const app = this.st.apps.find((a) => a.id === decodeURIComponent(m[1]!));
        if (!app) return this.err(res, 404, 'not_found', 'app not installed');
        const fixed = app.source === 'builtin' || app.source === 'remote_mcp';
        this.json(res, 200, {
          app_id: app.id,
          updatable: !fixed,
          reason: fixed ? `${app.name} is built in and updates with opentruffle` : null,
          source: fixed ? null : `ghcr.io/example/${app.id}:latest`,
          kind: fixed ? null : 'oci',
          runner: fixed ? null : 'podman',
        });
      }),
      r('POST', '/apps/update', ({ res, body }) => {
        const app = this.st.apps.find((a) => a.id === body.app_id);
        if (!app) return this.err(res, 404, 'not_found', `${String(body.app_id)} is not installed`);
        const source = String(body.source ?? `ghcr.io/example/${app.id}:latest`);
        const blockers = source.includes('needs-setup')
          ? ['new install step "workspace" (text) needs input the installed connections do not have']
          : [];
        const next = '1.3.0';
        const connections = this.st.connections.filter((c) => c.app_id === app.id).length;
        const result = {
          app_id: app.id,
          dry_run: Boolean(body.dry_run),
          applied: false,
          from_version: app.version,
          to_version: next,
          source,
          changes:
            app.version === next
              ? []
              : [
                  { field: 'version', from: app.version, to: next },
                  ...(blockers.length
                    ? [
                        {
                          field: 'install_steps',
                          from: { removed: [] },
                          to: { added: ['text:workspace'], changed: [] },
                        },
                      ]
                    : []),
                ],
          blockers,
          connections,
        };
        if (body.dry_run) return this.json(res, 200, result);
        if (blockers.length)
          return this.json(res, 409, {
            error: {
              code: 'conflict',
              message: 'cannot update in place; redeploy with --replace',
              details: { blockers, changes: result.changes },
            },
          });
        const updated = {
          ...app,
          version: next,
          manifest: { ...app.manifest, version: next },
          updated_at: Date.now(),
        };
        this.st.apps = this.st.apps.map((a) => (a.id === app.id ? updated : a));
        this.json(res, 200, { ...result, applied: true, tools: 4, app: updated });
      }),
      r('GET', '/apps/data', ({ res }) => this.json(res, 200, { sources: this.dataSources() })),
      r('DELETE', '/apps/:id/data', ({ res, m }) => {
        const id = decodeURIComponent(m[1]!);
        const gone = this.st.context.filter((x) => x.app_id === id);
        if (!gone.length && !this.st.apps.some((a) => a.id === id))
          return this.err(res, 404, 'not_found', 'no app with data on this box');
        this.st.context = this.st.context.filter((x) => x.app_id !== id);
        this.json(res, 200, { ok: true, deleted: gone.reduce((n, x) => n + x.items, 0) });
      }),
      r('DELETE', '/connections/:id/data', ({ res, m }) => {
        const id = decodeURIComponent(m[1]!);
        const gone = this.st.context.filter((x) => x.connection_id === id);
        if (!gone.length && !this.st.connections.some((c) => c.id === id))
          return this.err(res, 404, 'not_found', 'no connection with data on this box');
        this.st.context = this.st.context.filter((x) => x.connection_id !== id);
        this.json(res, 200, { ok: true, deleted: gone.reduce((n, x) => n + x.items, 0) });
      }),
      r('DELETE', '/apps/:id', ({ res, m, url }) => {
        const id = decodeURIComponent(m[1]!);
        if (!this.st.apps.some((a) => a.id === id)) return this.err(res, 404, 'not_found', 'No such app.');
        this.st.apps = this.st.apps.filter((a) => a.id !== id);
        this.st.connections = this.st.connections.filter((c) => c.app_id !== id);
        // Revoking access does not erase data unless asked (O10).
        if (url.searchParams.get('purge_data') === 'true')
          this.st.context = this.st.context.filter((x) => x.app_id !== id);
        this.json(res, 200, { ok: true });
      }),
      r('GET', '/apps/:id/connections', ({ res, m }) => {
        const id = decodeURIComponent(m[1]!);
        this.json(res, 200, { connections: this.st.connections.filter((c) => c.app_id === id) });
      }),
      r('POST', '/apps/:id/connections', ({ req, res, m, body }) => {
        const id = decodeURIComponent(m[1]!);
        const app = this.st.apps.find((a) => a.id === id);
        if (!app) return this.err(res, 404, 'not_found', 'No such app.');
        const label = String(body.label ?? `account ${this.st.connections.filter((c) => c.app_id === id).length + 1}`);
        const s = this.startInstall('connection', id, app.name, label, this.scriptFor(id, req));
        this.json(res, 201, s.session);
      }),
      r('PATCH', '/connections/:id', ({ res, m, body }) => {
        const c = this.st.connections.find((x) => x.id === m[1]);
        if (!c) return this.err(res, 404, 'not_found', 'No such connection.');
        if (typeof body.label === 'string') c.label = body.label;
        if (typeof body.permission === 'string') c.permission = body.permission as Connection['permission'];
        if ('review_notes' in body) c.review_notes = (body.review_notes as string | null) ?? null;
        if (typeof body.allow_proactive_writes === 'boolean') c.allow_proactive_writes = body.allow_proactive_writes;
        this.json(res, 200, c);
      }),
      r('POST', '/connections/:id/reconnect', ({ res, m }) => {
        const c = this.st.connections.find((x) => x.id === m[1]);
        if (!c) return this.err(res, 404, 'not_found', 'No such connection.');
        const app = this.st.apps.find((a) => a.id === c.app_id);
        const s = this.startInstall('reconnect', c.app_id, app?.name ?? c.app_id, c.label, [
          { type: 'form', fields: [{ id: 'token', label: 'Access token', secret: true }] },
        ]);
        s.session = { ...s.session, connection_id: c.id };
        this.json(res, 200, s.session);
      }),
      r('DELETE', '/connections/:id', ({ res, m, url }) => {
        this.st.connections = this.st.connections.filter((c) => c.id !== m[1]);
        if (url.searchParams.get('purge_data') === 'true')
          this.st.context = this.st.context.filter((x) => x.connection_id !== m[1]);
        this.json(res, 200, { ok: true });
      }),
      // ---- package routes (tool icons, sandbox tools and skills, browser profiles) ----
      r('GET', '/tools/icons', ({ res }) =>
        this.json(res, 200, {
          icons: { 'com.slack.work.send_message': 'SlackLogo', com__slack__work__send_message: 'SlackLogo' },
        }),
      ),
      r('GET', '/sandbox/tools', ({ res }) => this.json(res, 200, { tools: this.st.userTools })),
      r('GET', '/sandbox/tools/:name', ({ res, m }) => {
        const t = this.st.userTools.find((x) => x.name === m[1]);
        if (!t) return this.err(res, 404, 'not_found', 'no such tool');
        this.json(res, 200, { tool: t, code: USER_TOOL_CODE[t.name] ?? '' });
      }),
      r('PATCH', '/sandbox/tools/:name', ({ res, m, body }) => {
        const t = this.st.userTools.find((x) => x.name === m[1]);
        if (!t) return this.err(res, 404, 'not_found', 'no such tool');
        if (typeof body.enabled !== 'boolean') return this.err(res, 400, 'validation_error', 'expected {enabled}');
        t.enabled = body.enabled;
        this.json(res, 200, { tool: t });
      }),
      r('DELETE', '/sandbox/tools/:name', ({ res, m }) => {
        const before = this.st.userTools.length;
        this.st.userTools = this.st.userTools.filter((x) => x.name !== m[1]);
        if (this.st.userTools.length === before) return this.err(res, 404, 'not_found', 'no such tool');
        this.json(res, 200, { ok: true });
      }),
      r('GET', '/sandbox/skills', ({ res }) => this.json(res, 200, { skills: this.st.skills })),
      r('GET', '/browser/profiles', ({ res }) =>
        this.json(res, 200, {
          profiles: this.st.browserProfiles.map((p) => p.profile),
          access: this.st.browserProfiles,
        }),
      ),
      r('DELETE', '/browser/profiles/:profile', ({ res, m }) => {
        const before = this.st.browserProfiles.length;
        this.st.browserProfiles = this.st.browserProfiles.filter((p) => p.profile !== m[1]);
        if (this.st.browserProfiles.length === before) return this.err(res, 404, 'not_found', 'no such profile');
        this.json(res, 200, { ok: true });
      }),
      r('PUT', '/browser/profiles/:profile/sites', ({ res, m, body }) => {
        const profile = decodeURIComponent(m[1]!);
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile))
          return this.err(res, 400, 'invalid_profile', 'invalid profile');
        const site = String(body.site ?? '')
          .toLowerCase()
          .replace(/^www\./, '');
        if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(site)) return this.err(res, 400, 'invalid_site', 'not a site');
        let p = this.st.browserProfiles.find((x) => x.profile === profile);
        if (!p) {
          p = { profile, signed_in: false, signed_in_at: null, sites: [] };
          this.st.browserProfiles.push(p);
        }
        if (!p.sites.some((x) => x.site === site)) p.sites.push({ site, granted_at: Date.now() });
        this.json(res, 200, { access: p });
      }),
      r('DELETE', '/browser/profiles/:profile/sites/:site', ({ res, m }) => {
        const p = this.st.browserProfiles.find((x) => x.profile === m[1]);
        const site = decodeURIComponent(m[2]!);
        if (!p?.sites.some((x) => x.site === site)) return this.err(res, 404, 'not_found', 'not allowed');
        p.sites = p.sites.filter((x) => x.site !== site);
        this.json(res, 200, { access: p });
      }),
      r('GET', '/permissions/global', ({ res }) => this.json(res, 200, this.globalPermission())),
      r('PUT', '/permissions/global', ({ res, body }) => {
        const b = body as GlobalPermissionSetting;
        if (!['read_only', 'read_write', 'auto_review'].includes(String(b.permission)))
          return this.err(res, 400, 'bad_request', 'Unknown permission.');
        this.st.settings.global_permission = b.permission;
        this.st.settings.auto_pay_under_usd = b.auto_pay_under_usd ?? null;
        this.json(res, 200, this.globalPermission());
      }),

      // ---- schedules ----
      r('GET', '/schedules', ({ res, url }) => {
        const owner = url.searchParams.get('owner');
        this.json(res, 200, { schedules: this.st.schedules.filter((s) => !owner || s.owner === owner) });
      }),
      r('GET', '/schedules/:id', ({ res, m }) => {
        const s = this.st.schedules.find((x) => x.id === m[1]);
        return s ? this.json(res, 200, s) : this.err(res, 404, 'not_found', 'No such schedule.');
      }),
      r('POST', '/schedules', ({ res, body }) => {
        if (!String(body.name ?? '').trim()) return this.err(res, 400, 'bad_request', 'name is required');
        const spec = body.spec as Schedule['spec'];
        const s: Schedule = {
          id: this.id('sch'),
          owner: 'user',
          app_id: null,
          name: String(body.name),
          kind: spec.kind,
          spec,
          action: body.action as Schedule['action'],
          gate_tool: (body.gate_tool as string | null | undefined) ?? null,
          enabled: body.enabled !== false,
          next_run_at: null,
          last_run_at: null,
          last_status: null,
          created_at: Date.now(),
        };
        s.next_run_at = this.nextRun(s);
        this.st.schedules.push(s);
        this.json(res, 201, s);
      }),
      r('PATCH', '/schedules/:id', ({ res, m, body }) => {
        const i = this.st.schedules.findIndex((x) => x.id === m[1]);
        if (i < 0) return this.err(res, 404, 'not_found', 'No such schedule.');
        const cur = this.st.schedules[i]!;
        const next: Schedule = {
          ...cur,
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(body.spec ? { spec: body.spec as Schedule['spec'], kind: (body.spec as Schedule['spec']).kind } : {}),
          ...(body.action ? { action: body.action as Schedule['action'] } : {}),
          ...('gate_tool' in body ? { gate_tool: (body.gate_tool as string | null) ?? null } : {}),
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        };
        next.next_run_at = this.nextRun(next);
        this.st.schedules[i] = next;
        this.json(res, 200, next);
      }),
      r('DELETE', '/schedules/:id', ({ res, m }) => {
        this.st.schedules = this.st.schedules.filter((x) => x.id !== m[1]);
        this.json(res, 200, { ok: true });
      }),
      r('POST', '/schedules/:id/run', ({ res, m }) => {
        const s = this.st.schedules.find((x) => x.id === m[1]);
        if (!s) return this.err(res, 404, 'not_found', 'No such schedule.');
        s.last_run_at = Date.now();
        s.last_status = 'running';
        this.emit('schedule.fired', { schedule_id: s.id, name: s.name, status: 'running', run_id: null });
        this.json(res, 202, { run_id: `run_${randomUUID().slice(0, 8)}`, job_id: null });
      }),

      // ---- dream ----
      r('GET', '/dreams', ({ res }) =>
        this.json(res, 200, { status: this.dreamStatus(), dreams: [], adapters: this.st.adapters }),
      ),
      r('GET', '/dreams/settings', ({ res }) => this.json(res, 200, dreamSettingsOf(this.st.settings))),
      r('PUT', '/dreams/settings', ({ res, body }) => {
        const w = body.window as [string, string] | undefined;
        if (!Array.isArray(w) || w.length !== 2) return this.err(res, 400, 'bad_request', 'window is required');
        this.st.settings.dream = {
          ...this.st.settings.dream,
          window: w,
          duration: (body.duration as Settings['dream']['duration']) ?? this.st.settings.dream.duration,
          review_before: !!body.review_before,
          enabled: body.enabled !== false,
        };
        this.json(res, 200, dreamSettingsOf(this.st.settings));
      }),
      r('POST', '/dreams/doctor', ({ res }) => {
        const previous = this.st.settings.dream.mode;
        this.st.settings.dream = { ...this.st.settings.dream, mode: 'weights', mode_reason: null };
        this.json(res, 200, {
          ok: true,
          mode: 'weights',
          reason: null,
          previous_mode: previous,
          report: { ok: true, served: true, checks: [] },
          serve_check: { ok: true, detail: 'ok' },
        });
      }),
      r('POST', '/adapters/:id/activate', ({ res, m }) => {
        const target = this.st.adapters.find((a) => a.id === m[1]);
        if (!target) return this.err(res, 404, 'not_found', 'No such adapter.');
        for (const a of this.st.adapters) if (a.status === 'active') a.status = 'previous';
        target.status = 'active';
        this.st.activeAdapter = target.id;
        this.json(res, 202, this.dreamStatus());
      }),
      r('POST', '/adapters/reset', ({ res }) => {
        for (const a of this.st.adapters) if (a.status === 'active') a.status = 'previous';
        this.st.activeAdapter = null;
        this.json(res, 202, this.dreamStatus());
      }),

      // ---- speech ----
      r('POST', '/speech/tts', ({ res }) => {
        res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'no-store' });
        res.end(SILENT_WAV);
      }),

      // ---- system ----
      r('GET', '/system/status', ({ res }) => this.json(res, 200, this.systemStatus())),
      r('GET', '/system/profile', ({ res }) => this.json(res, 200, { profile: this.st.profileName })),
      r('PUT', '/system/profile', ({ res, body }) => {
        const p = String(body.profile);
        if (!['standard', 'lean', 'turbo', 'max'].includes(p))
          return this.err(res, 400, 'bad_request', 'Unknown profile.');
        this.st.profileName = p as SystemStatus['profile'];
        this.json(res, 202, { profile: this.st.profileName });
      }),
      r('POST', '/system/airgap', ({ res, body }) => {
        this.st.settings.airgap = !!body.on;
        if (body.on) {
          this.st.remote = { ...this.st.remote, on: false, tailscale: 'stopped', url: null, login_url: null };
          this.st.settings.remote = { ...this.st.settings.remote, enabled: false };
        }
        this.json(res, 200, this.airgapVerify());
      }),
      r('GET', '/system/airgap/verify', ({ res }) => this.json(res, 200, this.airgapVerify())),
      r('GET', '/system/remote', ({ res }) => {
        if (this.st.remote.on && this.st.remote.tailscale === 'needs_login') {
          this.st.remotePolls += 1;
          if (this.st.remotePolls >= 3) this.finishRemoteLogin();
        }
        this.json(res, 200, this.st.remote);
      }),
      r('POST', '/system/remote', ({ res, body }) => {
        if (this.st.settings.airgap && body.on)
          return this.err(res, 409, 'airgap', 'Remote access is unavailable in air-gap mode.');
        const on = !!body.on;
        const loginServer =
          typeof body.login_server === 'string' ? body.login_server : this.st.settings.remote.login_server;
        this.st.settings.remote = { enabled: on, login_server: loginServer };
        this.st.remotePolls = 0;
        this.st.remote = on
          ? {
              ...this.st.remote,
              on: true,
              tailscale: 'needs_login',
              url: null,
              login_url: `${loginServer ?? 'https://login.tailscale.com'}/a/1f2e3d4c`,
            }
          : { ...this.st.remote, on: false, tailscale: 'stopped', url: null, login_url: null };
        this.json(res, 200, this.st.remote);
      }),
      r('GET', '/system/updates', ({ res }) => {
        if (this.st.updates.downloading && --this.st.downloadPolls <= 0) this.finishDownload();
        this.json(res, 200, this.updatesView());
      }),
      // "Check now": asks for the latest release even with automatic checks off, and answers at
      // once; where the box downloads releases, a newer one starts downloading in the background.
      r('POST', '/system/updates/check', ({ res }) => {
        if (this.st.settings.airgap) return this.err(res, 409, 'airgap', 'update checks are off in air-gap mode');
        this.st.updates = { ...this.st.updates, checked_at: Date.now() };
        const u = this.st.updates;
        if (u.available && u.can_download && !u.downloaded && !u.downloading) this.startDownload(false);
        this.json(res, 200, this.updatesView());
      }),
      r('POST', '/system/updates/download', ({ res }) => {
        if (this.st.settings.airgap) return this.err(res, 409, 'airgap', 'update downloads are off in air-gap mode');
        const u = this.st.updates;
        if (!u.can_download)
          return this.err(res, 501, 'download_unsupported', 'this box does not download releases itself');
        if (!u.available) return this.err(res, 409, 'no_update', 'there is no newer release to download');
        if (!u.downloaded) this.startDownload(false);
        this.json(res, 202, this.updatesView());
      }),
      r('POST', '/system/updates/apply', ({ res }) => {
        const u = this.st.updates;
        if (!u.downloaded && this.st.settings.airgap)
          return this.err(res, 409, 'airgap', 'update downloads are off in air-gap mode');
        if (!u.available) return this.err(res, 409, 'not_staged', 'no downloaded update to apply');
        if (u.downloaded) this.st.updates = { ...u, applied: true };
        else if (u.can_download) this.startDownload(true);
        else return this.err(res, 409, 'not_staged', 'no downloaded update to apply');
        this.json(res, 202, this.updatesView());
      }),
      // Long-context jobs (§1.4 L4; shared long-jobs.ts).
      r('GET', '/long-jobs', ({ res }) =>
        this.json(res, 200, {
          jobs: [],
          engine: { available: true, reason: null, active: false, max_tokens: 1_048_576, slot_tokens: 131_072 },
        }),
      ),
      r('GET', '/system/storage', ({ res }) =>
        this.json(res, 200, {
          path: '/var/lib/opentruffle',
          total_bytes: 1863 * 1024 ** 3,
          free_bytes: 1240 * 1024 ** 3,
          used_bytes: 623 * 1024 ** 3,
          level: 'ok',
        }),
      ),
      r('POST', '/system/backup', ({ res }) => {
        const now = Date.now();
        this.json(res, 200, {
          path: `/var/lib/opentruffle/backups/ot-${now}.tar.zst`,
          bytes: 48_213_002,
          created_at: now,
        });
      }),
      r('POST', '/system/export', ({ res }) => {
        const id = this.id('exp');
        const data = Buffer.from(JSON.stringify({ settings: this.st.settings, memories: this.st.memories }, null, 2));
        this.st.exports.set(id, data);
        this.json(res, 200, {
          path: `/var/lib/opentruffle/exports/${id}.json`,
          bytes: data.length,
          created_at: Date.now(),
          download_url: `/system/exports/${id}`,
        });
      }),
      r('GET', '/system/exports/:id', ({ res, m }) => {
        const data = this.st.exports.get(m[1]!);
        if (!data) return this.err(res, 404, 'not_found', 'This export link was already used.');
        this.st.exports.delete(m[1]!);
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-disposition': `attachment; filename="opentruffle-export.json"`,
        });
        res.end(data);
      }),
      r('GET', '/system/logs', ({ res, url }) => {
        if (!this.journal) return this.err(res, 501, 'journal_unavailable', 'journalctl: command not found');
        const unit = url.searchParams.get('unit') ?? 'opentruffle-core';
        const tail = Math.min(5000, Number(url.searchParams.get('tail') ?? 200));
        const n = Math.min(tail, 40);
        const t0 = Date.now() - n * 1000;
        const lines = Array.from(
          { length: n },
          (_, i) =>
            `${new Date(t0 + i * 1000).toISOString()} ${unit}[812]: ${i % 7 === 0 ? 'heartbeat ok' : `handled request ${i}`}`,
        );
        this.json(res, 200, { unit, lines });
      }),
      r('GET', '/system/lan/ca.crt', ({ res }) => {
        res.writeHead(200, {
          'content-type': 'application/x-x509-ca-cert',
          'content-disposition': 'attachment; filename="opentruffle-ca.crt"',
          'x-ot-ca-sha256': FAKE_CA_SHA256,
        });
        res.end(CA_PEM);
      }),
      r('POST', '/system/factory-reset', ({ res, body }) => {
        if (this.requireReauth) {
          return this.err(res, 403, 'reauth_required', 'sign in again (passphrase or passkey) to do this');
        }
        if (body.confirm !== 'RESET') return this.err(res, 400, 'bad_request', 'Type RESET to confirm.');
        this.json(res, 202, { ok: true });
        // After the answer, like the real box restarting into onboarding.
        setTimeout(() => this.resetFresh(), 10);
      }),
    ];
  }

  // ---------------------------------------------------------------------------------------------
  // Handlers
  // ---------------------------------------------------------------------------------------------

  private newCodes(prefix: string): string[] {
    return Array.from(
      { length: 10 },
      // As long as the box's own codes (`XXXX-XXXX-XXXX`), so layouts are tested at the real width.
      (_, k) =>
        `${prefix}${String(k + 1).padStart(2, '0')}-${randomUUID().slice(0, 4)}-${randomUUID().slice(0, 4)}`.toUpperCase(),
    );
  }

  private setup({ res, body }: Ctx): void {
    if (this.setupComplete) {
      this.err(res, 409, 'already_setup', 'This box is already set up.');
      return;
    }
    const pass = typeof body.passphrase === 'string' ? body.passphrase : '';
    if (pass.length < 10) {
      this.err(res, 400, 'bad_request', 'Use at least 10 characters.');
      return;
    }
    if (typeof body.device_name !== 'string' || !body.device_name.trim()) {
      this.err(res, 400, 'bad_request', 'device_name is required');
      return;
    }
    this.passphrase = pass;
    this.setupComplete = true;
    this.recoveryCodes = this.newCodes('RS');
    const s = this.st.settings;
    if (typeof body.user_name === 'string') s.user_name = body.user_name;
    if (typeof body.assistant_name === 'string') s.assistant_name = body.assistant_name;
    if (typeof body.timezone === 'string') s.timezone = body.timezone;
    const now = Date.now();
    this.st.devices = [
      {
        id: 'dev_mock',
        name: body.device_name.trim(),
        user_agent: null,
        has_push: false,
        notify: true,
        created_at: now,
        last_seen_at: now,
      },
    ];
    this.json(res, 201, { session: this.newSession(res), recovery_codes: this.recoveryCodes });
  }

  private ensureDevice(id: string): Device {
    let d = this.st.devices.find((x) => x.id === id);
    if (!d) {
      const now = Date.now();
      d = {
        id,
        name: 'This device',
        user_agent: null,
        has_push: false,
        notify: true,
        created_at: now,
        last_seen_at: now,
      };
      this.st.devices.push(d);
    }
    return d;
  }

  /** Every row in the version chain that contains `id` (following superseded_by both ways). */
  chainOf(id: string): Set<string> {
    const out = new Set<string>();
    const byId = new Map(this.st.memories.map((x) => [x.id, x]));
    if (!byId.has(id)) return out;
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      if (out.has(cur)) continue;
      out.add(cur);
      const row = byId.get(cur);
      if (row?.superseded_by) stack.push(row.superseded_by);
      for (const x of this.st.memories) if (x.superseded_by === cur) stack.push(x.id);
    }
    return out;
  }

  private listMemories({ res, url }: Ctx): void {
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const tag = url.searchParams.get('tag');
    const history = url.searchParams.get('include_retired') === 'true';
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? 50)));
    const offset = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const matches = (x: Memory) => (!q || x.text.toLowerCase().includes(q)) && (!tag || x.tags.includes(tag));
    const asOfRaw = url.searchParams.get('as_of');
    const asOf = asOfRaw !== null && /^\d+$/.test(asOfRaw) ? Number(asOfRaw) : null;
    let rows: Memory[];
    if (asOf !== null) {
      // Core's point-in-time filter: not retracted, started by then and not yet ended.
      const retracted = (x: Memory) =>
        x.retired_at !== null &&
        (x.valid_to == null || ['corrected', 'deleted', 'incorrect'].includes(x.retire_reason ?? ''));
      rows = this.st.memories.filter((x) => {
        const start = x.valid_from ?? x.created_at;
        const end = x.valid_to ?? null;
        return matches(x) && !retracted(x) && start <= asOf && (end === null || (end > start && end > asOf));
      });
    } else if (history) {
      // Whole chains, so the editor can show every version of a matching memory.
      const keep = new Set<string>();
      for (const x of this.st.memories) if (matches(x)) for (const id of this.chainOf(x.id)) keep.add(id);
      rows = this.st.memories.filter((x) => keep.has(x.id));
    } else {
      rows = this.st.memories.filter((x) => isHead(x) && matches(x));
    }
    rows.sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id));
    const page = rows.slice(offset, offset + limit);
    const next = offset + limit < rows.length ? String(offset + limit) : null;
    this.json(res, 200, { items: page, next_cursor: next, ...(asOf !== null ? { as_of: asOf } : {}) });
  }

  /**
   * ADD-only edits (§4.6): changing the text or kind writes a new row and closes the old one.
   * With a new `valid_from` the fact changed over time (old row valid until then); without one
   * it is a correction (old row closed with an empty interval). Tags, importance and dates
   * alone are edited in place. Only the current version may be edited.
   */
  private patchMemory({ res, m, body }: Ctx): void {
    const cur = this.st.memories.find((x) => x.id === m[1]);
    if (!cur) {
      this.err(res, 404, 'not_found', 'No such memory.');
      return;
    }
    if (!isHead(cur)) {
      this.err(res, 409, 'not_current', 'This is not the current version of the memory.');
      return;
    }
    const now = Date.now();
    const textChanged = typeof body.text === 'string' && body.text !== cur.text;
    const kindChanged = typeof body.kind === 'string' && body.kind !== cur.kind;
    const vf = 'valid_from' in body ? ((body.valid_from as number | null) ?? null) : undefined;
    const vt = 'valid_to' in body ? ((body.valid_to as number | null) ?? null) : undefined;
    const shared = {
      ...(Array.isArray(body.tags) ? { tags: body.tags as string[] } : {}),
      ...(Array.isArray(body.entity_ids) ? { entity_ids: body.entity_ids as string[] } : {}),
      ...(typeof body.importance === 'number' ? { importance: body.importance } : {}),
      ...(typeof body.confidence === 'number' ? { confidence: body.confidence } : {}),
    };
    if (!textChanged && !kindChanged) {
      Object.assign(cur, shared, vf !== undefined ? { valid_from: vf } : {}, vt !== undefined ? { valid_to: vt } : {}, {
        updated_at: now,
      });
      this.json(res, 200, cur);
      return;
    }
    const next: Memory = {
      ...cur,
      ...shared,
      id: this.id('mem'),
      text: textChanged ? String(body.text) : cur.text,
      kind: kindChanged ? (body.kind as Memory['kind']) : cur.kind,
      valid_from: vf !== undefined ? vf : (cur.valid_from ?? null),
      valid_to: vt !== undefined ? vt : null,
      superseded_by: null,
      created_by: 'user',
      trust: 'user',
      created_at: now,
      updated_at: now,
    };
    const start = cur.valid_from ?? cur.created_at;
    cur.valid_to = vf !== undefined && vf !== null && vf > start ? vf : start;
    cur.superseded_by = next.id;
    cur.updated_at = now;
    this.st.memories.push(next);
    this.emit('memory.changed', { entity: 'memory', op: 'update', id: next.id });
    this.json(res, 200, next);
  }

  private globalPermission(): GlobalPermissionSetting {
    return { permission: this.st.settings.global_permission, auto_pay_under_usd: this.st.settings.auto_pay_under_usd };
  }

  private appIdFromSource(source: string): string {
    const host = /^https?:\/\/([^/]+)/.exec(source)?.[1] ?? source.replace(/[^a-z0-9.]+/gi, '.');
    const parts = host.toLowerCase().split('.').filter(Boolean).reverse();
    return parts.length >= 2 ? parts.join('.').replace(/[^a-z0-9.-]/g, '') : `local.${parts.join('') || 'app'}`;
  }

  private nameFromSource(source: string): string {
    const host = /^https?:\/\/([^/]+)/.exec(source)?.[1] ?? source;
    const main =
      host.split('.').filter((p) => !['www', 'mcp', 'api', 'com', 'io', 'org', 'dev'].includes(p))[0] ?? host;
    return main.charAt(0).toUpperCase() + main.slice(1);
  }

  /** The prompts each app walks through in the fake. */
  private scriptFor(appId: string, req: IncomingMessage): InstallPrompt[] {
    const origin = `http://${req.headers.host ?? '127.0.0.1'}`;
    const welcome = (name: string): InstallPrompt => ({
      type: 'welcome',
      markdown: `**${name} is connected.** I will read the last 90 days in the background and tell you what I learn.`,
    });
    switch (appId) {
      case 'so.notion':
        return [
          {
            type: 'form',
            fields: [{ id: 'token', label: 'Integration token', secret: true, placeholder: 'secret_…' }],
          },
          welcome('Notion'),
        ];
      case 'org.telegram':
        return [
          {
            type: 'form',
            fields: [
              { id: 'bot_token', label: 'Bot token', secret: true, help: 'From @BotFather.' },
              { id: 'chat_id', label: 'Chat id', secret: false, optional: true },
            ],
          },
          welcome('Telegram'),
        ];
      case 'com.github':
        return [
          {
            type: 'device_code',
            verification_uri: 'https://github.com/login/device',
            user_code: 'WDJB-MJHT',
            expires_at: Date.now() + 15 * 60_000,
          },
          welcome('GitHub'),
        ];
      case 'io.homeassistant':
        return [
          {
            type: 'form',
            fields: [
              {
                id: 'url',
                label: 'Home Assistant address',
                secret: false,
                placeholder: 'http://homeassistant.local:8123',
              },
            ],
          },
          { type: 'files', id: 'cert', label: 'Certificate (optional for local HTTP)', accept: ['.pem', '.crt'] },
          welcome('Home Assistant'),
        ];
      case 'com.google.gmail':
      case 'com.google.calendar':
        return [
          { type: 'oauth', authorize_url: `${origin}/__fake/oauth/SESSION` },
          welcome(appId.endsWith('gmail') ? 'Gmail' : 'Google Calendar'),
        ];
      case 'dev.opentruffle.feeds':
        // The built-in feeds app asks for its URLs and has no welcome note.
        return [
          {
            type: 'form',
            fields: [
              {
                id: 'feeds',
                label: 'Feed URLs',
                secret: false,
                placeholder: 'https://example.com/feed.xml https://blog.example.org',
              },
            ],
          },
        ];
      case 'com.slack':
        return [{ type: 'form', fields: [{ id: 'token', label: 'Slack token', secret: true }] }, welcome('Slack')];
      default:
        return [welcome(this.nameFromSource(appId.split('.').reverse().join('.')))];
    }
  }

  private startInstall(
    kind: ScriptedSession['kind'],
    appId: string,
    appName: string,
    label: string,
    steps: InstallPrompt[],
  ): ScriptedSession {
    const id = this.id('inst');
    const fixed = steps.map((p) =>
      p.type === 'oauth' ? { ...p, authorize_url: p.authorize_url.replace('SESSION', id) } : p,
    );
    const s: ScriptedSession = {
      session: {
        id,
        app_id: appId,
        connection_id: null,
        status: 'running',
        step_index: 0,
        step_count: fixed.filter((p) => p.type !== 'welcome').length,
        step_type: null,
        prompt: { type: 'progress', message: kind === 'install' ? `Installing ${appName}…` : 'Preparing…', log: [] },
        error: null,
      },
      steps: fixed,
      runningPolls: 1,
      approvePolls: 2,
      kind,
      appName,
      label,
      answers: [],
    };
    this.st.installs.set(id, s);
    return s;
  }

  /** The box works for a moment (one poll), then shows the next prompt or finishes. */
  private advanceOnPoll(s: ScriptedSession): void {
    const st = s.session.status;
    if (st === 'running') {
      if (s.runningPolls > 0) {
        s.runningPolls -= 1;
        return;
      }
      this.showNext(s);
      return;
    }
    if (st === 'awaiting_user' && s.session.prompt?.type === 'device_code') {
      s.approvePolls -= 1;
      if (s.approvePolls <= 0) this.advance(s, 1);
    }
  }

  /** The current step was answered: work briefly, then move on. */
  private advance(s: ScriptedSession, by: number): void {
    s.steps = s.steps.slice(by);
    s.session = {
      ...s.session,
      status: 'running',
      step_index: s.session.step_index + by,
      prompt: { type: 'progress', message: 'Checking…', log: [] },
    };
    s.runningPolls = 1;
  }

  private showNext(s: ScriptedSession): void {
    const p = s.steps[0];
    if (!p || p.type === 'welcome') {
      this.completeInstall(s, p?.type === 'welcome' ? p : null);
      return;
    }
    s.session = { ...s.session, status: 'awaiting_user', step_type: p.type, prompt: p };
  }

  private completeInstall(s: ScriptedSession, welcome: InstallPrompt | null): void {
    const now = Date.now();
    let connectionId = s.session.connection_id;
    if (s.kind === 'install' && !this.st.apps.some((a) => a.id === s.session.app_id)) {
      const entry = this.st.catalog.find((e) => e.bundle_id === s.session.app_id);
      this.st.apps.push(
        appOf(s.session.app_id, s.appName, entry ? 'container' : 'remote_mcp', now, {
          description: entry?.description ?? '',
        }),
      );
    }
    if (s.kind === 'reconnect' && connectionId) {
      const c = this.st.connections.find((x) => x.id === connectionId);
      if (c) {
        c.status = 'ok';
        c.consecutive_auth_failures = 0;
      }
    } else {
      connectionId = this.id('con');
      this.st.connections.push(
        connectionOf(connectionId, s.session.app_id, s.label, now, { created_at: now, account_hint: null }),
      );
    }
    s.session = {
      ...s.session,
      status: 'done',
      connection_id: connectionId,
      step_index: s.session.step_count,
      step_type: 'welcome',
      prompt: welcome,
    };
    this.emit('app.installed', { app_id: s.session.app_id, version: '1.2.0', connection_id: connectionId });
  }

  private nextRun(s: Schedule): number | null {
    if (!s.enabled) return null;
    if (s.spec.kind === 'once') return s.spec.at > Date.now() ? s.spec.at : null;
    return Date.now() + 3_600_000;
  }

  private dreamStatus(): DreamStatus {
    const s = this.st.settings;
    const next = new Date();
    const [h, mm] = s.dream.window[0].split(':').map(Number);
    next.setHours(h ?? 1, mm ?? 0, 0, 0);
    if (next.getTime() < Date.now()) next.setTime(next.getTime() + DAY);
    const previous = this.st.adapters.find((a) => a.status === 'previous');
    return {
      mode: !s.dream.enabled
        ? 'disabled'
        : this.st.profileName === 'standard' || this.st.profileName === 'lean' || this.st.profileName === 'turbo'
          ? s.dream.mode
          : 'disabled_profile',
      mode_reason: s.dream.mode_reason,
      current: null,
      phase: null,
      pct: null,
      active_adapter_id: this.st.activeAdapter,
      previous_adapter_id: previous?.id ?? null,
      pending_lessons: 0,
      next_window_start: s.dream.enabled ? next.getTime() : null,
      idle_since: Date.now() - 600_000,
      back_by: null,
    };
  }

  private airgapVerify(): AirgapVerify {
    const on = this.st.settings.airgap;
    return {
      on,
      nft_loaded: on,
      drop_packets: on ? 1284 : 0,
      drop_bytes: on ? 96_310 : 0,
      test_connect: { target: '1.1.1.1:443', blocked: on, ...(on ? {} : { detail: 'connected' }) },
      disabled_features: on ? ['web_search', 'web_fetch', 'frontier', 'app_store', 'update_check', 'remote'] : [],
    };
  }

  private systemStatus(): SystemStatus {
    const gufo = this.st.profileName === 'turbo' || this.st.profileName === 'max';
    const now = Date.now();
    const tokS = this.tokSOverride ?? { prefill: gufo ? 3120 : 940, decode: gufo ? 118 : 52.4 };
    const engineTokS =
      tokS.prefill !== null || tokS.decode !== null
        ? {
            ...(tokS.prefill !== null ? { prefill: tokS.prefill } : {}),
            ...(tokS.decode !== null ? { decode: tokS.decode } : {}),
          }
        : undefined;
    return {
      version: this.st.updates.current,
      uptime_s: 3 * 86_400 + 4 * 3600 + 12 * 60,
      profile: this.st.profileName,
      engines: [
        {
          unit: gufo ? 'ot-gufo' : 'ot-llm-core',
          state: 'active',
          health: { status: 'ok', checked_at: now },
          ...(engineTokS ? { tok_s: engineTokS } : {}),
        },
        { unit: 'ot-llm-embed', state: 'active', health: { status: 'ok', checked_at: now } },
        { unit: 'ot-searxng', state: this.st.settings.airgap ? 'inactive' : 'active' },
        { unit: 'ot-browser', state: 'inactive' },
      ],
      slots: [
        { id: 0, busy: false, thread_id: 0, n_ctx: 131_072, n_past: 18_200 },
        { id: 1, busy: true, thread_id: 1, n_ctx: 131_072, n_past: 4_096 },
        { id: 2, busy: false, thread_id: null },
        { id: 3, busy: false, thread_id: null },
      ],
      tok_s: tokS,
      memory: {
        total_bytes: 128 * 1024 ** 3,
        used_bytes: 81 * 1024 ** 3,
        gtt_total_bytes: 96 * 1024 ** 3,
        gtt_used_bytes: 63 * 1024 ** 3,
      },
      dream_mode: this.dreamStatus().mode,
      airgap: this.st.settings.airgap,
      remote: { on: this.st.remote.on, url: this.st.remote.url },
      latency: {
        user: { p50_ms: 2400, p90_ms: 7800, p99_ms: 21_000, n: 412 },
        schedule: { p50_ms: 18_000, p90_ms: 61_000, p99_ms: 140_000, n: 57 },
      },
      jobs: { queued: 1, running: 1, failed_24h: 0 },
    };
  }

  private updatesView(): Omit<FakeUpdates, 'applied'> {
    const { applied: _applied, ...view } = this.st.updates;
    return view;
  }

  private startDownload(thenApply: boolean): void {
    const u = this.st.updates;
    this.st.downloadPolls = 2;
    this.st.updates = {
      ...u,
      downloading: true,
      downloading_version: u.latest,
      download_error: null,
      apply_after_download: u.apply_after_download || thenApply,
    };
  }

  private finishDownload(): void {
    const u = this.st.updates;
    this.st.updates = {
      ...u,
      downloading: false,
      downloading_version: null,
      downloaded: true,
      applied: u.applied || u.apply_after_download,
      apply_after_download: false,
    };
  }

  private dataSources() {
    return this.st.context.map((x) => {
      const conn = x.connection_id ? this.st.connections.find((c) => c.id === x.connection_id) : undefined;
      const app = this.st.apps.find((a) => a.id === x.app_id);
      const live = x.connection_id ? conn !== undefined : app !== undefined;
      return {
        app_id: x.app_id,
        app_name: app?.name ?? x.app_name,
        connection_id: x.connection_id,
        label: conn?.label ?? null,
        items: x.items,
        first_at: x.last_at - 30 * DAY,
        last_at: x.last_at,
        status: live ? ('connected' as const) : ('removed' as const),
      };
    });
  }

  finishRemoteLogin(): void {
    const r = this.st.remote;
    if (!r.on) return;
    this.st.remote = { ...r, tailscale: 'running', login_url: null, url: 'https://box.tail1234.ts.net' };
  }

  // ---------------------------------------------------------------------------------------------
  // Control endpoints
  // ---------------------------------------------------------------------------------------------

  private async fakeControl(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const raw = await this.readBody(req);
    const b = raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
    const path = url.pathname;
    if (path === '/__fake/reset') {
      if (b.fresh) this.resetFresh();
      else this.reset();
      return this.json(res, 200, { ok: true });
    }
    if (path === '/__fake/remote-login') {
      this.finishRemoteLogin();
      return this.json(res, 200, { ok: true });
    }
    if (path === '/__fake/updates') {
      this.st.updates = { ...this.st.updates, ...(b as Partial<FakeUpdates>) };
      return this.json(res, 200, this.st.updates);
    }
    if (path === '/__fake/journal') {
      this.journal = b.available !== false;
      return this.json(res, 200, { available: this.journal });
    }
    if (path === '/__fake/reauth') {
      this.requireReauth = b.required === true;
      return this.json(res, 200, { required: this.requireReauth });
    }
    if (path === '/__fake/dream') {
      this.st.settings.dream = {
        ...this.st.settings.dream,
        ...(typeof b.mode === 'string' ? { mode: b.mode as Settings['dream']['mode'] } : {}),
        ...('mode_reason' in b ? { mode_reason: (b.mode_reason as string | null) ?? null } : {}),
      };
      return this.json(res, 200, this.dreamStatus());
    }
    if (path === '/__fake/tok-s') {
      this.tokSOverride =
        b.reset === true
          ? null
          : {
              prefill: typeof b.prefill === 'number' ? b.prefill : null,
              decode: typeof b.decode === 'number' ? b.decode : null,
            };
      return this.json(res, 200, { tok_s: this.tokSOverride });
    }
    if (path === '/__fake/state') {
      return this.json(res, 200, {
        setupComplete: this.setupComplete,
        passphrase: this.passphrase,
        recoveryCodes: this.recoveryCodes,
        settings: this.st.settings,
        memories: this.st.memories,
        apps: this.st.apps,
        connections: this.st.connections,
        schedules: this.st.schedules,
        userTools: this.st.userTools,
        browserProfiles: this.st.browserProfiles,
        passkeys: this.st.passkeys,
        devices: this.st.devices,
        remote: this.st.remote,
        updates: this.st.updates,
        context: this.st.context,
      });
    }
    const oauth = /^\/__fake\/oauth\/([^/]+)$/.exec(path);
    if (oauth) {
      const s = this.st.installs.get(oauth[1]!);
      if (s?.session.status === 'awaiting_user' && s.session.prompt?.type === 'oauth') this.advance(s, 1);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Signed in</title><p>Signed in. You can close this tab.</p>');
      return;
    }
    return this.err(res, 404, 'not_found', path);
  }
}

export async function startSettingsBackend(opts: MockOptions = {}): Promise<SettingsBackend> {
  const m = new SettingsBackend(opts);
  await m.listen();
  return m;
}
