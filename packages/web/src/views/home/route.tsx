import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { z } from 'zod';
import { defineView } from '../../lib/routing';

const optionalText = z
  .union([z.string(), z.number().transform(String)])
  .optional()
  .catch(undefined);

/**
 * `/` is Home (§5.2). `?card=<id>` opens a card in the focus layer (Back closes it, and links
 * such as push notifications can open one). `?meeting=start&mode=&title=&calendar_event_id=` is
 * the meeting-prep card's "Join to take notes" (meeting-link.ts). Other params (`?source=pwa`)
 * pass through.
 */
export const homeSearch = z.looseObject({
  card: z.string().min(1).optional().catch(undefined),
  meeting: z.literal('start').optional().catch(undefined),
  mode: z.enum(['online', 'in_person']).optional().catch(undefined),
  title: optionalText,
  calendar_event_id: optionalText,
});

export default defineView(({ shell }) =>
  createRoute({
    getParentRoute: () => shell,
    path: '/',
    validateSearch: homeSearch,
    component: lazyRouteComponent(() => import('./HomeView'), 'HomeView'),
  }),
);
