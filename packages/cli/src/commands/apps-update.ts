import type { App, AppManifestParsed, InstallRequest } from '@opentruffle/shared';
import { API_PREFIX } from '@opentruffle/shared';
import type { Ctx } from '../context.js';
import { ApiCallError, CliError, ConnectError, EXIT, UsageError } from '../exit.js';
import { type ApiClient, apiError } from '../http/client.js';

/**
 * `ot apps deploy --update` and `--replace` (§1.6 D9, `truffile deploy --update/--replace`).
 *
 * --update redeploys an installed app in place through `POST /api/apps/update` (a package route
 * of @opentruffle/apps; not in the shared route table): new code and manifest, same connections,
 * sign-ins, permissions and data. It is refused (409, with `details.blockers`) when the new
 * version needs install answers the connections never gave.
 *
 * --replace uninstalls the app (keeping the data its connections brought in) and installs the
 * new version from scratch, asking every install step again.
 */

export const UPDATE_PATH = '/apps/update';
/** A redeploy may build an image: allow it the time an install takes. */
const UPDATE_TIMEOUT_MS = 30 * 60_000;

type Apps = typeof import('@opentruffle/apps');
export type UpdateResult = import('@opentruffle/apps').AppUpdateResult;

const appsPkg = (): Promise<Apps> => import('@opentruffle/apps');

/** `POST /api/apps/update`; a non-2xx answer throws ApiCallError (409 carries the blockers). */
export async function postUpdate(
  client: ApiClient,
  body: { source?: string; kind?: InstallRequest['kind']; app_id?: string; dry_run?: boolean },
): Promise<UpdateResult> {
  const { AppUpdateResult } = await appsPkg();
  const res = await client.raw('POST', `${API_PREFIX}${UPDATE_PATH}`, {
    json: body,
    timeoutMs: body.dry_run ? 600_000 : UPDATE_TIMEOUT_MS,
  });
  // A box from before redeploys answers its generic "no route" 404.
  if (res.status === 404 && (!res.body.length || res.body.toString('utf8').includes('no route for'))) {
    throw new CliError(`${client.origin} cannot redeploy apps (no ${UPDATE_PATH}); update opentruffle on the box`);
  }
  if (res.status < 200 || res.status >= 300) throw apiError(res, `POST ${UPDATE_PATH}`);
  let json: unknown;
  try {
    json = JSON.parse(res.body.toString('utf8'));
  } catch {
    throw new CliError(`POST ${UPDATE_PATH}: ${client.origin} did not answer with JSON`);
  }
  const parsed = AppUpdateResult.safeParse(json);
  if (!parsed.success) throw new CliError(`POST ${UPDATE_PATH}: unexpected response shape from ${client.origin}`);
  return parsed.data;
}

/** The installed manifest of `appId`, from `GET /apps` (undefined: not installed). */
export async function installedApp(client: ApiClient, appId: string): Promise<App | undefined> {
  const { apps } = await client.call('GET /apps');
  return apps.find((a) => a.id === appId);
}

/** A local preview of `--update`: compare the directory's manifest with the installed one. */
export async function localUpdatePreview(
  installed: App,
  next: AppManifestParsed,
  connections: number,
): Promise<Pick<UpdateResult, 'app_id' | 'from_version' | 'to_version' | 'changes' | 'blockers' | 'connections'>> {
  const { manifestChanges, updateBlockers } = await appsPkg();
  return {
    app_id: installed.id,
    from_version: installed.version,
    to_version: next.version,
    changes: manifestChanges(installed.manifest, next),
    blockers: updateBlockers(installed.manifest, next, connections),
    connections,
  };
}

const show = (v: unknown): string => {
  if (v === null || v === undefined) return '-';
  if (typeof v === 'string') return v;
  const s = JSON.stringify(v);
  return s.length > 70 ? `${s.slice(0, 67)}…` : s;
};

/** Human summary of a redeploy (or its preview). */
export function printUpdate(
  ctx: Ctx,
  r: Pick<UpdateResult, 'app_id' | 'from_version' | 'to_version' | 'changes' | 'blockers' | 'connections'> &
    Partial<Pick<UpdateResult, 'applied' | 'tools'>>,
  o: { dryRun: boolean },
): void {
  const head = o.dryRun
    ? `Dry run: would update ${r.app_id} ${r.from_version} → ${r.to_version}`
    : `updated ${r.app_id} ${r.from_version} → ${r.to_version}`;
  ctx.out(head);
  if (!r.changes.length) ctx.out('  manifest unchanged (new code only)');
  for (const c of r.changes) {
    if (c.field === 'install_steps') {
      const to = c.to as { added: string[]; changed: string[] };
      const from = c.from as { removed: string[] };
      const parts = [
        to.added.length ? `added ${to.added.join(', ')}` : '',
        to.changed.length ? `changed ${to.changed.join(', ')}` : '',
        from.removed.length ? `removed ${from.removed.join(', ')}` : '',
      ].filter(Boolean);
      ctx.out(`  install_steps  ${parts.join('; ')}`);
    } else ctx.out(`  ${c.field.padEnd(14)} ${show(c.from)} → ${show(c.to)}`);
  }
  const keeps = `${r.connections} connection${r.connections === 1 ? '' : 's'}`;
  if (!o.dryRun && r.applied) {
    ctx.out(`  kept ${keeps} with their sign-ins and data${r.tools !== undefined ? `; ${r.tools} tools indexed` : ''}`);
  } else if (o.dryRun && !r.blockers.length) ctx.out(`  keeps ${keeps} with their sign-ins and data`);
  for (const b of r.blockers) ctx.out(`  ✗ ${b}`);
  if (r.blockers.length) ctx.out('  cannot update in place: redeploy with --replace (uninstall, then install)');
}

/** Map a 409 from the update route to a readable failure (exit 1) that names the blockers. */
export function updateRefused(ctx: Ctx, err: unknown): never {
  if (err instanceof ApiCallError && err.status === 409) {
    const blockers = ((err.details as { blockers?: unknown } | undefined)?.blockers ?? []) as string[];
    if (!ctx.json) for (const b of blockers) ctx.err(`✗ ${b}`);
    throw new CliError(
      blockers.length
        ? 'the new version cannot be updated in place; redeploy with --replace (uninstall, then install)'
        : err.message,
      EXIT.error,
      err.details,
    );
  }
  throw err;
}

/** Confirm a replace: it removes the app's connections and their sign-ins. */
export async function confirmReplace(ctx: Ctx, app: App, yes: boolean): Promise<boolean> {
  if (yes) return true;
  const n = app.connection_count ?? 0;
  const answer = await ctx.io.prompt(
    `Replace ${app.name} (${app.id} ${app.version})? This uninstalls it and removes its ${n} connection${n === 1 ? '' : 's'} and sign-ins (their data stays), then installs the new version. [y/N] `,
  );
  if (answer === null) throw new UsageError('--replace removes the installed app: confirm with --yes');
  return /^y(es)?$/i.test(answer.trim());
}

/**
 * Which installed app a non-local install source names, for `--replace` (undefined: it cannot
 * be told, which a replace treats as "not installed yet"). A replace never needs the update
 * route, so a box without it, or a source the route will not redeploy (a remote MCP server, a
 * catalog preset without an image), falls back to a lookup that does not use it.
 */
export async function identifyApp(
  client: ApiClient,
  body: { source: string; kind?: InstallRequest['kind'] },
): Promise<string | undefined> {
  const { detectSourceKind, remoteBundleId } = await appsPkg();
  const kind = body.kind ?? detectSourceKind(body.source, new Set());
  // A remote MCP server's bundle id is derived from its URL (the update route refuses these).
  if (kind === 'remote_mcp') {
    try {
      return remoteBundleId(body.source);
    } catch {
      return undefined;
    }
  }
  try {
    return (await postUpdate(client, { source: body.source, ...(body.kind ? { kind: body.kind } : {}), dry_run: true }))
      .app_id;
  } catch (err) {
    // 400: the route will not redeploy this source; 404: unknown source or app not installed;
    // 501: redeploys are off on this box; a plain CliError: the box predates the route.
    const cannotTell =
      err instanceof ApiCallError
        ? [400, 404, 501].includes(err.status)
        : err instanceof CliError && !(err instanceof ConnectError);
    if (!cannotTell) throw err;
  }
  if (kind === 'catalog' || kind === 'builtin') {
    // A catalog source is the entry's bundle id.
    try {
      const { apps } = await client.call('GET /apps/catalog', { query: { q: body.source } });
      return apps.find((e) => e.bundle_id === body.source)?.bundle_id ?? body.source;
    } catch (err) {
      if (!(err instanceof CliError) || err instanceof ConnectError) throw err;
      return body.source;
    }
  }
  return undefined;
}
