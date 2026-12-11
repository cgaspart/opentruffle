import { createRoute, lazyRouteComponent, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { defineView } from '../../lib/routing';
import { itemPathTarget } from './deep-link';

/**
 * `/settings` (section list, or an overview beside it on wide screens) and
 * `/settings/<section>`. Search params open things directly: `?new=1` starts a new item
 * (the `+` menu's "Create schedule", the PWA shortcut "New memory"), `?tab=` picks a tab,
 * `?id=` focuses one item and `?reconnect=<connection id>` starts that account's reconnect flow
 * (Settings → Apps: the A5 sign-in card and push). `/settings/<section>/<id>` is accepted too
 * (cards and pushes sent by earlier versions) and redirects to `?id=`.
 */
export const settingsSearch = z.object({
  new: z.coerce.number().int().optional().catch(undefined),
  tab: z.string().optional().catch(undefined),
  id: z.string().optional().catch(undefined),
  reconnect: z.string().min(1).max(200).optional().catch(undefined),
});
export type SettingsSearch = z.infer<typeof settingsSearch>;

export default defineView(({ shell }) => [
  createRoute({
    getParentRoute: () => shell,
    path: '/settings',
    validateSearch: settingsSearch,
    staticData: { leftIcon: 'home' },
    component: lazyRouteComponent(() => import('./SettingsView'), 'SettingsIndex'),
  }),
  createRoute({
    getParentRoute: () => shell,
    path: '/settings/$section',
    validateSearch: settingsSearch,
    staticData: { leftIcon: 'home' },
    component: lazyRouteComponent(() => import('./SettingsView'), 'SettingsSectionPage'),
  }),
  createRoute({
    getParentRoute: () => shell,
    path: '/settings/$section/$item',
    validateSearch: settingsSearch,
    beforeLoad: ({ params, search }) => {
      const t = itemPathTarget(params as { section: string; item: string }, search as SettingsSearch);
      throw redirect({ to: '/settings/$section', params: { section: t.section }, search: t.search, replace: true });
    },
  }),
]);
