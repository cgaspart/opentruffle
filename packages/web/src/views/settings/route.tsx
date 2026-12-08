import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { z } from 'zod';
import { defineView } from '../../lib/routing';

/**
 * `/settings` (section list, or an overview beside it on wide screens) and
 * `/settings/<section>`. Search params open things directly: `?new=1` starts a new item
 * (the `+` menu's "Create schedule", the PWA shortcut "New memory"), `?tab=` picks a tab and
 * `?id=` focuses one item.
 */
export const settingsSearch = z.object({
  new: z.coerce.number().int().optional().catch(undefined),
  tab: z.string().optional().catch(undefined),
  id: z.string().optional().catch(undefined),
});
export type SettingsSearch = z.infer<typeof settingsSearch>;

export default defineView(({ shell }) => [
  createRoute({
    getParentRoute: () => shell,
    path: '/settings',
    validateSearch: settingsSearch,
    component: lazyRouteComponent(() => import('./SettingsView'), 'SettingsIndex'),
  }),
  createRoute({
    getParentRoute: () => shell,
    path: '/settings/$section',
    validateSearch: settingsSearch,
    component: lazyRouteComponent(() => import('./SettingsView'), 'SettingsSectionPage'),
  }),
]);
