import type { AuthStatus } from '@opentruffle/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Outlet, useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { Toaster } from '../components/ui/Toaster';
import { onUnauthorized } from '../lib/api';
import { qk } from '../lib/query';

/** Root of every route: toasts and the global "session expired → login" handler. */
export function RootLayout() {
  const qc = useQueryClient();
  const router = useRouter();
  useEffect(
    () =>
      onUnauthorized(() => {
        const prev = qc.getQueryData<AuthStatus>(qk.authStatus);
        qc.setQueryData<AuthStatus>(qk.authStatus, {
          setup_complete: prev?.setup_complete ?? true,
          authenticated: false,
          device_id: null,
        });
        const loc = router.state.location;
        if (loc.pathname.startsWith('/login') || loc.pathname.startsWith('/onboarding')) return;
        void router.navigate({ to: '/login', search: { redirect: loc.href }, replace: true });
      }),
    [qc, router],
  );
  return (
    <>
      <Outlet />
      <Toaster />
    </>
  );
}
