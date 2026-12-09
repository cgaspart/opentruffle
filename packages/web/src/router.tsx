import type { AuthStatus } from '@opentruffle/shared';
import {
  type AnyRoute,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  redirect,
} from '@tanstack/react-router';
import { authStatusQuery } from './lib/auth';
import { isMobileLayout } from './lib/platform';
import { queryClient } from './lib/query';
import type { RouterContext, ViewModule, ViewParents } from './lib/routing';
import { AppShell } from './shell/AppShell';
import { NotFound, RouteError } from './shell/Fallbacks';
import { RootLayout } from './shell/RootLayout';

/**
 * Route tree. Views register themselves: every `views/<name>/route.tsx` default-exports a
 * `defineView` factory (see lib/routing.ts), discovered here at build time. This file does not
 * change when a view is added.
 */

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
  notFoundComponent: NotFound,
  errorComponent: RouteError,
  beforeLoad: ({ location }) => {
    // Installed PWA launches at `/?source=pwa`; phones go straight into Convo (§5.2).
    const search = location.search as Record<string, unknown>;
    if (location.pathname === '/' && search.source === 'pwa' && isMobileLayout()) {
      throw redirect({ to: '/convo', replace: true });
    }
  },
});

/** Signed-in screens: canvas, bottom bar, live events. */
const shellRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'shell',
  component: AppShell,
  beforeLoad: async ({ context, location }) => {
    let status: AuthStatus;
    try {
      status = await context.queryClient.ensureQueryData(authStatusQuery);
    } catch {
      // The box is unreachable: let the view render its own offline state rather than bouncing
      // to login (cached data may still be useful).
      return;
    }
    if (!status.authenticated) {
      throw redirect({ to: '/login', search: { redirect: location.href }, replace: true });
    }
  },
});

/** Full-screen flows without the shell or the auth guard. */
const bareRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'bare',
  component: Outlet,
});

const parents: ViewParents = { shell: shellRoute, bare: bareRoute };

const modules = import.meta.glob<ViewModule>('./views/*/route.tsx', { eager: true });

export function collectViewRoutes(mods: Record<string, ViewModule>, p: ViewParents) {
  const shell: AnyRoute[] = [];
  const bare: AnyRoute[] = [];
  for (const path of Object.keys(mods).sort()) {
    const factory = mods[path]?.default;
    if (typeof factory !== 'function') {
      console.error(`[router] ${path} must default-export defineView(...)`);
      continue;
    }
    const made = factory(p);
    for (const r of Array.isArray(made) ? made : [made]) {
      (r.options.getParentRoute?.() === p.bare ? bare : shell).push(r);
    }
  }
  return { shell, bare };
}

const views = collectViewRoutes(modules, parents);

// A build without a view at `/` (Home normally claims it) opens Convo there.
const hasIndex = views.shell.some((r) => (r.options as { path?: string }).path === '/');
const indexFallback = createRoute({
  getParentRoute: () => shellRoute,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/convo', replace: true });
  },
});

const routeTree = rootRoute.addChildren([
  shellRoute.addChildren(hasIndex ? views.shell : [...views.shell, indexFallback]),
  bareRoute.addChildren(views.bare),
]);

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
  defaultPreloadStaleTime: 0,
  scrollRestoration: false,
  defaultNotFoundComponent: NotFound,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
