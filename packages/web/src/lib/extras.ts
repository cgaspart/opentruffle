import { UpdateInfo } from '@opentruffle/shared';
import { z } from 'zod';

/**
 * Routes the box serves beside the shared route table (contract gaps: the server's
 * SYSTEM_EXTRA_ROUTES and apps' APPS_EXTRA_ROUTES). Called with `api.extra`. Extra fields are
 * optional so an older box degrades to what UpdateInfo alone says.
 */

/** `GET /system/updates` and the update actions: UpdateInfo plus the background download. */
export const UpdateStatus = UpdateInfo.extend({
  downloading: z.boolean().optional(),
  downloading_version: z.string().nullable().optional(),
  download_error: z.string().nullable().optional(),
  can_download: z.boolean().optional(),
  apply_after_download: z.boolean().optional(),
});
export type UpdateStatus = z.infer<typeof UpdateStatus>;

/** `GET /system/storage`: free space under the box's data directory. */
export const StorageStatus = z.object({
  path: z.string(),
  total_bytes: z.number(),
  free_bytes: z.number(),
  used_bytes: z.number(),
  level: z.enum(['ok', 'low', 'critical']),
});
export type StorageStatus = z.infer<typeof StorageStatus>;

/** `GET /apps/data`: what each app and connection brought in, removed ones included. */
export const DataSource = z.object({
  app_id: z.string(),
  app_name: z.string().nullable(),
  connection_id: z.string().nullable(),
  label: z.string().nullable(),
  items: z.number().int(),
  first_at: z.number().nullable(),
  last_at: z.number().nullable(),
  status: z.enum(['connected', 'removed']),
});
export type DataSource = z.infer<typeof DataSource>;
export const DataSources = z.object({ sources: z.array(DataSource) });
export const PurgeResult = z.object({ ok: z.literal(true), deleted: z.number().int() });

export const EXTRA = {
  updates: { method: 'GET', path: '/system/updates' },
  updatesApply: { method: 'POST', path: '/system/updates/apply' },
  updatesCheck: { method: 'POST', path: '/system/updates/check' },
  updatesDownload: { method: 'POST', path: '/system/updates/download' },
  storage: { method: 'GET', path: '/system/storage' },
  dataSources: { method: 'GET', path: '/apps/data' },
  connectionData: (id: string) => ({ method: 'DELETE', path: `/connections/${encodeURIComponent(id)}/data` }),
  appData: (id: string) => ({ method: 'DELETE', path: `/apps/${encodeURIComponent(id)}/data` }),
} as const;
