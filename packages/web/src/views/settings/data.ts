import type { Settings } from '@opentruffle/shared';
import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { useSettings } from '../../lib/auth';
import { qk } from '../../lib/query';
import { errorMessage, toast } from '../../lib/toast';

/** Query keys owned by Settings (other caches use lib/query's `qk`). */
export const sk = {
  memoryItems: (q: string, tag: string | null, history: boolean, asOf: number | null = null) =>
    ['memory', 'items', q, tag, history, asOf] as const,
  memoryItemsAll: ['memory', 'items'] as const,
  memoryTags: ['memory', 'tags'] as const,
  profile: ['memory', 'profile'] as const,
  insights: (retired: boolean) => ['memory', 'insights', retired] as const,
  insightsAll: ['memory', 'insights'] as const,
  entities: (q: string) => ['memory', 'entities', q] as const,
  entity: (id: string) => ['memory', 'entity', id] as const,
  customInstructions: ['memory', 'custom-instructions'] as const,
  schedules: ['schedules'] as const,
  apps: ['apps', 'installed'] as const,
  catalog: (q: string) => ['apps', 'catalog', q] as const,
  connections: (appId: string) => ['apps', 'connections', appId] as const,
  connectionsAll: ['apps', 'connections'] as const,
  installSession: (id: string) => ['apps', 'install', id] as const,
  globalPermission: ['permissions', 'global'] as const,
  devices: ['devices'] as const,
  passkeys: ['auth', 'passkeys'] as const,
  apiKeys: ['api-keys'] as const,
  systemStatus: ['system', 'status'] as const,
  systemProfile: ['system', 'profile'] as const,
  airgap: ['system', 'airgap'] as const,
  updates: ['system', 'updates'] as const,
  storage: ['system', 'storage'] as const,
  dataSources: ['apps', 'data'] as const,
  logs: (unit: string) => ['system', 'logs', unit] as const,
  dreamAll: qk.dreamAll,
  dreams: qk.dreamOverview,
  dreamSettings: qk.dreamSettings,
  longJobs: ['long-jobs'] as const,
  threads: qk.threads,
  remote: qk.remote,
};

/** Every key of a settings value that is itself an object: PUT replaces it whole. */
type Patch = Partial<Settings>;

const SETTINGS_SAVE = ['settings', 'save'] as const;

/** The mutation behind `usePatchSettings` (exported for tests). */
export function patchSettingsOptions(
  qc: QueryClient,
  put: (patch: Patch) => Promise<Settings> = (patch) => api.call('PUT /settings', { body: patch }),
) {
  return {
    mutationKey: SETTINGS_SAVE,
    mutationFn: put,
    onMutate: async (patch: Patch) => {
      await qc.cancelQueries({ queryKey: qk.settings });
      const prev = qc.getQueryData<Settings>(qk.settings);
      if (prev) qc.setQueryData<Settings>(qk.settings, { ...prev, ...patch });
      return { prev };
    },
    onError: (e: unknown, _patch: Patch, ctx: { prev: Settings | undefined } | undefined) => {
      if (ctx?.prev) qc.setQueryData(qk.settings, ctx.prev);
      // What was rolled back to may predate a save that went through meanwhile: ask the box.
      void qc.invalidateQueries({ queryKey: qk.settings });
      toast.error('Setting not saved', { body: errorMessage(e) });
    },
    onSuccess: (next: Settings) => {
      // Several saves can be in flight (two switches in a row, a time typed digit by digit). An
      // earlier answer does not hold the later changes, and writing it would flick those controls
      // back; the answer to the last save holds them all.
      if (qc.isMutating({ mutationKey: SETTINGS_SAVE }) === 1) qc.setQueryData(qk.settings, next);
    },
  };
}

/**
 * `PUT /settings` with an optimistic cache update. Nested groups (quiet hours, audio, ambient…)
 * must be sent complete; `merge` helps build them from the current value.
 */
export function usePatchSettings() {
  const qc = useQueryClient();
  return useMutation(patchSettingsOptions(qc));
}

/** Shallow-merge a nested settings group with the current value. */
export function merge<K extends keyof Settings>(s: Settings, key: K, patch: Partial<Settings[K]>): Pick<Settings, K> {
  return { [key]: { ...(s[key] as object), ...(patch as object) } } as Pick<Settings, K>;
}

/**
 * Whether air-gap mode is on (§6.3). While it is, the box runs `tailscale down` and turns off the
 * app store, remote MCP connectors, web search, frontier models and update checks, so the
 * controls for those are disabled everywhere they appear, not only under Privacy.
 */
export function useAirgap(): boolean {
  return useSettings().data?.airgap ?? false;
}
