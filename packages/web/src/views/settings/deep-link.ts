/**
 * Deep links into Settings (pure helpers, unit-tested): `/settings/<section>/<id>` from earlier
 * versions' cards and pushes, and the A5 reconnect link
 * `/settings/apps?id=<app id>&reconnect=<connection id>` that the sign-in card and push open.
 */

export interface SettingsSearchLike {
  new?: number | undefined;
  tab?: string | undefined;
  id?: string | undefined;
  reconnect?: string | undefined;
}

/** `/settings/<section>/<item>?…` → `/settings/<section>?id=<item>&…` (the path segment wins). */
export function itemPathTarget(
  params: { section: string; item: string },
  search: SettingsSearchLike,
): { section: string; search: SettingsSearchLike } {
  const out: SettingsSearchLike = {};
  for (const [k, v] of Object.entries(search) as [keyof SettingsSearchLike, never][]) {
    if (v !== undefined) out[k] = v;
  }
  out.id = params.item;
  return { section: params.section, search: out };
}

export interface ReconnectRequest {
  connectionId: string;
  appId: string | null;
  /** Title of the install flow dialog: the app's name when known. */
  title: string;
}

/** What `?reconnect=` asks for, given the installed apps (null when it asks for nothing). */
export function reconnectRequest(
  search: SettingsSearchLike,
  apps: readonly { id: string; name: string }[] | undefined,
): ReconnectRequest | null {
  const connectionId = search.reconnect?.trim();
  if (!connectionId) return null;
  const appId = search.id?.trim() || null;
  const app = appId ? apps?.find((a) => a.id === appId) : undefined;
  return { connectionId, appId, title: app?.name ?? 'Reconnect account' };
}

/** The search params left once a deep link was handled (`reconnect` is one-shot; `id` stays). */
export function withoutReconnect<T extends SettingsSearchLike>(search: T): T {
  const { reconnect: _drop, ...rest } = search;
  return rest as T;
}
