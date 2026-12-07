import type { QueryClient } from '@tanstack/react-query';
import type { AnyRoute } from '@tanstack/react-router';

/**
 * View route modules (§8.2 overlap rules). Every web chunk adds its screen by creating
 * `src/views/<name>/route.tsx` whose default export is `defineView(...)`. `router.tsx` discovers
 * these files with `import.meta.glob`, so adding a view never edits the router.
 *
 *   // views/dream/route.tsx
 *   export default defineView(({ shell }) =>
 *     createRoute({ getParentRoute: () => shell, path: '/dream', component: lazyRouteComponent(() => import('./DreamView')) }),
 *   );
 *
 * Parents:
 * - `shell`: signed-in screens with the gradient canvas and bottom bar (Home, Convo, Map, Dream, Settings).
 * - `bare`: full-screen flows without the shell or the auth guard (login, onboarding).
 */
export interface ViewParents {
  shell: AnyRoute;
  bare: AnyRoute;
}

export type ViewFactory = (parents: ViewParents) => AnyRoute | AnyRoute[];

export interface ViewModule {
  default: ViewFactory;
}

export function defineView(factory: ViewFactory): ViewFactory {
  return factory;
}

export interface RouterContext {
  queryClient: QueryClient;
}

declare module '@tanstack/react-router' {
  interface StaticDataRouteOption {
    /** The view renders its own bottom bar (Convo's composer) instead of the shell's Ask bar. */
    ownBottomBar?: boolean;
    /** Left bottom-bar icon: the Map shows a house that returns Home (§5.2). */
    leftIcon?: 'map' | 'home';
    /** Canvas treatment behind the view. */
    canvas?: 'soft' | 'quiet';
  }
}
