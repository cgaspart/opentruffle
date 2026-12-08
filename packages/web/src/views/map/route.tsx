import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { defineView } from '../../lib/routing';
import { mapSearch } from './search';

/** `/map` (§5.2, §5.3): the knowledge map. It brings its own Ask bar and a Home button. */
export default defineView(({ shell }) =>
  createRoute({
    getParentRoute: () => shell,
    path: '/map',
    validateSearch: mapSearch,
    staticData: { ownBottomBar: true, leftIcon: 'home', canvas: 'quiet' },
    component: lazyRouteComponent(() => import('./MapView'), 'MapView'),
  }),
);
