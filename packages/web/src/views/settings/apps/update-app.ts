import type { AppUpdateInfo, AppUpdateResult, InstallRequest, ManifestChange } from '@opentruffle/shared';
import { type ApiClient, ApiRequestError, api, createApiClient, notifyUnauthorized } from '../../../lib/api';

/**
 * Redeploying an installed app (§1.6 D9, `ot apps deploy --update` / `--replace`) from Settings →
 * Apps, through the typed client: `GET /apps/:id/update` says whether and from where an app can be
 * redeployed, and `POST /apps/update` previews (`dry_run`) or applies the new version.
 */

export type { AppUpdateInfo, AppUpdateResult, ManifestChange } from '@opentruffle/shared';

export interface AppUpdateBody {
  app_id: string;
  source?: string;
  kind?: NonNullable<InstallRequest['kind']>;
  dry_run?: boolean;
}

export interface UpdateClientOptions {
  /** Origin prefix (empty = same origin); with `fetch`, calls go through a client of their own. */
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

const clientFor = (o: UpdateClientOptions): ApiClient =>
  o.baseUrl !== undefined || o.fetch
    ? createApiClient({
        ...(o.baseUrl !== undefined ? { baseUrl: o.baseUrl } : {}),
        ...(o.fetch ? { fetch: o.fetch } : {}),
        onUnauthorized: notifyUnauthorized,
      })
    : api;

/** A box from before redeploys has no such route: its generic 404 becomes a clear message. */
function olderBox(e: unknown): never {
  if (e instanceof ApiRequestError && e.status === 404 && e.code === 'not_found' && /^no route for /.test(e.message)) {
    throw new ApiRequestError(404, 'not_supported', 'This box cannot update apps yet. Update opentruffle first.');
  }
  throw e;
}

/** `GET /api/apps/:id/update`. */
export function fetchUpdateInfo(appId: string, o: UpdateClientOptions = {}): Promise<AppUpdateInfo> {
  return clientFor(o)
    .call('GET /apps/:id/update', { params: { id: appId }, ...(o.signal ? { signal: o.signal } : {}) })
    .catch(olderBox);
}

/** `POST /api/apps/update`: a preview with `dry_run`, otherwise the redeploy itself. */
export function postAppUpdate(body: AppUpdateBody, o: UpdateClientOptions = {}): Promise<AppUpdateResult> {
  return clientFor(o)
    .call('POST /apps/update', { body, ...(o.signal ? { signal: o.signal } : {}) })
    .catch(olderBox);
}

/** The blockers a 409 carries (`error.details.blockers`), if any. */
export function blockersOf(e: unknown): string[] {
  if (!(e instanceof ApiRequestError) || e.status !== 409) return [];
  const b = (e.details as { blockers?: unknown } | null | undefined)?.blockers;
  return Array.isArray(b) ? b.filter((x): x is string => typeof x === 'string') : [];
}

const FIELD_LABEL: Record<string, string> = {
  name: 'Name',
  version: 'Version',
  description: 'Description',
  icon: 'Icon',
  phosphor_icon: 'Icon',
  image: 'Container image',
  build: 'Build',
  connections: 'Accounts',
  foreground: 'Tools server',
  background: 'Background task',
  remote_mcp: 'Remote MCP server',
  permissions_default: 'Default permission',
  network: 'Network access',
  skills: 'Skills',
  categories: 'Categories',
  homepage: 'Homepage',
  requires_internet: 'Needs the internet',
  install_steps: 'Setup steps',
};

const brief = (v: unknown): string => {
  if (v === null || v === undefined) return 'none';
  if (typeof v === 'string') return v.length > 60 ? `${v.slice(0, 57)}…` : v;
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'number') return String(v);
  const s = JSON.stringify(v);
  return s.length > 60 ? `${s.slice(0, 57)}…` : s;
};

/** A step key (`text:city`) as people read it. */
const stepName = (key: string) => key.split(':').slice(1).join(':') || key;

/** One readable line per manifest change. */
export function describeChange(c: ManifestChange): { label: string; text: string } {
  const label = FIELD_LABEL[c.field] ?? c.field;
  if (c.field === 'install_steps') {
    const to = (c.to ?? {}) as { added?: string[]; changed?: string[] };
    const from = (c.from ?? {}) as { removed?: string[] };
    const parts = [
      to.added?.length ? `adds ${to.added.map(stepName).join(', ')}` : '',
      to.changed?.length ? `changes ${to.changed.map(stepName).join(', ')}` : '',
      from.removed?.length ? `drops ${from.removed.map(stepName).join(', ')}` : '',
    ].filter(Boolean);
    return { label, text: parts.join('; ') || 'changed' };
  }
  if (c.field === 'description' || c.field === 'foreground' || c.field === 'build' || c.field === 'network') {
    return { label, text: c.from === null ? 'added' : c.to === null ? 'removed' : 'changed' };
  }
  return { label, text: `${brief(c.from)} → ${brief(c.to)}` };
}

/** The headline of a preview: what happens if the person goes ahead. */
export function updateVerdict(
  r: Pick<AppUpdateResult, 'from_version' | 'to_version' | 'changes' | 'blockers' | 'connections'>,
): {
  tone: 'go' | 'warn';
  title: string;
  body: string;
} {
  const accounts = `${r.connections} account${r.connections === 1 ? '' : 's'}`;
  if (r.blockers.length) {
    return {
      tone: 'warn',
      title: 'Needs a reinstall',
      body: 'This version cannot replace the installed one in place. Reinstalling removes its accounts and sign-ins (what it learned stays) and asks every setup step again.',
    };
  }
  const same = r.from_version === r.to_version;
  return {
    tone: 'go',
    title: same ? `Redeploy v${r.to_version}` : `Update v${r.from_version} → v${r.to_version}`,
    body: `${r.changes.length ? '' : 'Only the code changes. '}Keeps its ${accounts}, their sign-ins, permissions and data.`,
  };
}
