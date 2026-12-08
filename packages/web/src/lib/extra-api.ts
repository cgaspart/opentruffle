import { API_PREFIX, ApiError, UserTool } from '@opentruffle/shared';
import { z } from 'zod';
import { ApiRequestError } from './api';

/**
 * Routes the box serves that the shared API contract (api.ts) does not list yet: per-tool icons
 * (agent), self-authored tools and skills (sandbox) and browser profiles with their site grants
 * (browser). Same conventions as the typed client: same-origin cookies, JSON, ApiError bodies,
 * and every response checked against a schema here.
 */

export const ToolIcons = z.object({ icons: z.record(z.string(), z.string()) });
export type ToolIcons = z.infer<typeof ToolIcons>;

export const SkillInfo = z.object({
  name: z.string(),
  description: z.string(),
  source: z.enum(['installed', 'data', 'bundled']),
  app_id: z.string().nullable().optional(),
});
export type SkillInfo = z.infer<typeof SkillInfo>;

export const SiteGrant = z.object({ site: z.string(), granted_at: z.number() });
export const ProfileAccess = z.object({
  profile: z.string(),
  signed_in: z.boolean(),
  signed_in_at: z.number().nullable(),
  sites: z.array(SiteGrant),
});
export type ProfileAccess = z.infer<typeof ProfileAccess>;

const Ok = z.object({ ok: z.literal(true) });

export const extraRoutes = {
  toolIcons: { method: 'GET', path: () => '/tools/icons', response: ToolIcons },
  sandboxTools: { method: 'GET', path: () => '/sandbox/tools', response: z.object({ tools: z.array(UserTool) }) },
  sandboxTool: {
    method: 'GET',
    path: (name: string) => `/sandbox/tools/${encodeURIComponent(name)}`,
    response: z.object({ tool: UserTool, code: z.string() }),
  },
  setSandboxTool: {
    method: 'PATCH',
    path: (name: string) => `/sandbox/tools/${encodeURIComponent(name)}`,
    response: z.object({ tool: UserTool }),
  },
  deleteSandboxTool: {
    method: 'DELETE',
    path: (name: string) => `/sandbox/tools/${encodeURIComponent(name)}`,
    response: Ok,
  },
  skills: { method: 'GET', path: () => '/sandbox/skills', response: z.object({ skills: z.array(SkillInfo) }) },
  browserProfiles: {
    method: 'GET',
    path: () => '/browser/profiles',
    response: z.object({ profiles: z.array(z.string()), access: z.array(ProfileAccess).default([]) }),
  },
  deleteBrowserProfile: {
    method: 'DELETE',
    path: (profile: string) => `/browser/profiles/${encodeURIComponent(profile)}`,
    response: Ok,
  },
  grantSite: {
    method: 'PUT',
    path: (profile: string) => `/browser/profiles/${encodeURIComponent(profile)}/sites`,
    response: z.object({ access: ProfileAccess }),
  },
  revokeSite: {
    method: 'DELETE',
    path: (profile: string, site: string) =>
      `/browser/profiles/${encodeURIComponent(profile)}/sites/${encodeURIComponent(site)}`,
    response: z.object({ access: ProfileAccess }),
  },
} as const;

type Routes = typeof extraRoutes;
export type ExtraKey = keyof Routes;

export interface ExtraCallOptions<K extends ExtraKey> {
  args?: Parameters<Routes[K]['path']>;
  body?: unknown;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  baseUrl?: string;
}

async function errorFrom(res: Response): Promise<ApiRequestError> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // not JSON
  }
  const parsed = ApiError.safeParse(body);
  if (parsed.success) {
    const { code, message, details } = parsed.data.error;
    return new ApiRequestError(res.status, code, message, details);
  }
  return new ApiRequestError(res.status, `http_${res.status}`, res.statusText || `Request failed (${res.status})`);
}

/** Call one of the extra routes; resolves to the parsed response. */
export async function extraCall<K extends ExtraKey>(
  key: K,
  o: ExtraCallOptions<K> = {},
): Promise<z.infer<Routes[K]['response']>> {
  const route = extraRoutes[key];
  const path = (route.path as (...a: string[]) => string)(...((o.args ?? []) as string[]));
  const init: RequestInit = {
    method: route.method,
    credentials: 'same-origin',
    headers: { accept: 'application/json', ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
    ...(o.signal ? { signal: o.signal } : {}),
  };
  let res: Response;
  try {
    res = await (o.fetch ?? globalThis.fetch)(`${o.baseUrl ?? ''}${API_PREFIX}${path}`, init);
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    throw new ApiRequestError(0, 'network', 'Could not reach your box. Check the connection and try again.');
  }
  if (!res.ok) throw await errorFrom(res);
  const text = await res.text();
  const r = route.response.safeParse(text ? JSON.parse(text) : null);
  if (!r.success) throw new ApiRequestError(0, 'bad_response', `Unexpected response from ${route.method} ${path}`);
  return r.data as z.infer<Routes[K]['response']>;
}

/** The noVNC sign-in page of a browser profile, optionally opening `url` (same origin). */
export function browserSignInUrl(profile: string, url?: string): string {
  const q = new URLSearchParams({ profile });
  if (url) q.set('url', url);
  return `${API_PREFIX}/browser/vnc?${q.toString()}`;
}
