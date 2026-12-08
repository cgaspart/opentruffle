import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { z } from 'zod';
import { defineView } from '../../lib/routing';

/**
 * `/` is Home (§5.2). `?card=<id>` opens a card in the focus layer (Back closes it, and links
 * such as push notifications can open one). Other params (`?source=pwa`) pass through.
 */
export const homeSearch = z.looseObject({ card: z.string().min(1).optional().catch(undefined) });

export default defineView(({ shell }) =>
  createRoute({
    getParentRoute: () => shell,
    path: '/',
    validateSearch: homeSearch,
    component: lazyRouteComponent(() => import('./HomeView'), 'HomeView'),
  }),
);
