import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { defineView } from '../../lib/routing';

/** `/onboarding`: full screen, outside the shell and its sign-in guard (§5.2). */
export default defineView(({ bare }) =>
  createRoute({
    getParentRoute: () => bare,
    path: '/onboarding',
    component: lazyRouteComponent(() => import('./OnboardingView'), 'OnboardingView'),
  }),
);
