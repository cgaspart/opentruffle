import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { z } from 'zod';
import { defineView } from '../../lib/routing';

const loginSearch = z.object({ redirect: z.string().optional().catch(undefined) });

export default defineView(({ bare }) =>
  createRoute({
    getParentRoute: () => bare,
    path: '/login',
    validateSearch: loginSearch,
    component: lazyRouteComponent(() => import('./LoginView'), 'LoginView'),
  }),
);
