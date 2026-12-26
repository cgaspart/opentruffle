import type { AuthStatus } from '@opentruffle/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Outlet, useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { Toaster } from '../components/ui/Toaster';
import { onUnauthorized } from '../lib/api';
import { forgetEventCursor } from '../lib/events';
import { useKeyboardInset } from '../lib/keyboard';
import { useMeetingStore } from '../lib/meeting';
import { qk } from '../lib/query';
import { useRunStore, useStreamStore } from '../lib/stores';
import { useStandaloneViewportSync } from '../lib/viewport';
import { useConvoUi } from '../views/convo/store';

/** Root of every route: toasts and the global "session expired → login" handler. */
export function RootLayout() {
  const qc = useQueryClient();
  const router = useRouter();
  // Keep `--keyboard-inset` live across every view and overlay (Convo, CardFocus, Search, Dialogs),
  // and re-sync fixed viewport bounds after standalone PWA orientation changes (iOS WebKit).
  useKeyboardInset();
  useStandaloneViewportSync();
  useEffect(
    () =>
      onUnauthorized(() => {
        forgetEventCursor();
        useStreamStore.getState().clearAll();
        useRunStore.getState().reset();
        useConvoUi.getState().reset();
        // Meeting notes cannot be saved without a session: stop recording rather than keep the
        // microphone running behind the sign-in screen. The meeting resumes after signing in.
        useMeetingStore.getState().pause();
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
