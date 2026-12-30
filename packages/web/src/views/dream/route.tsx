import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { z } from 'zod';
import { queryClient } from '../../lib/query';
import { defineView } from '../../lib/routing';
import { startDreamEvents } from './events';

/** `/dream?dream=<id>` opens that night's detail sheet ("Dream finished" push links). */
const dreamSearch = z.object({ dream: z.string().min(1).optional().catch(undefined) });

// Progress lines accumulate from app start, so opening the tab mid-dream shows the stream so far.
startDreamEvents(queryClient);

export default defineView(({ shell }) =>
  createRoute({
    getParentRoute: () => shell,
    path: '/dream',
    staticData: { leftIcon: 'home' },
    validateSearch: dreamSearch,
    component: lazyRouteComponent(() => import('./DreamView'), 'DreamView'),
  }),
);
