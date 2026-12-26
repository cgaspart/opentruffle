import { useQueryClient } from '@tanstack/react-query';
import { Outlet, useLocation, useMatches } from '@tanstack/react-router';
import { useEffect } from 'react';
import { useThreads } from '../lib/convo';
import { unreadTotal } from '../lib/convo-cache';
import { startEvents } from '../lib/events';
import { rememberView } from '../lib/last-view';
import { startPresence } from '../lib/presence';
import { setBadge } from '../lib/push';
import { useMood, useUiStore } from '../lib/stores';
import { MeetingSlot } from '../views/convo/MeetingBar';
import { SearchOverlay } from '../views/convo/SearchOverlay';
import { AskBar, BottomBarFrame } from './BottomBar';
import { GradientCanvas } from './GradientCanvas';
import { MemoryDialog } from './MemoryDialog';

/** Signed-in shell: canvas, live events, presence, bottom bar and global overlays. */
export function AppShell() {
  const qc = useQueryClient();
  const mood = useMood();
  const matches = useMatches();
  const ownBottomBar = matches.some((m) => m.staticData?.ownBottomBar);
  const setSearch = useUiStore((s) => s.setSearch);
  const { data: threads } = useThreads();

  const href = useLocation({ select: (l) => l.href });
  useEffect(() => rememberView(href), [href]);

  useEffect(() => startEvents(qc), [qc]);
  useEffect(() => startPresence(), []);

  useEffect(() => {
    if (!threads) return;
    setBadge(unreadTotal(threads));
  }, [threads]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearch(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setSearch]);

  return (
    <div className="relative min-h-[var(--viewport-h)]">
      <GradientCanvas mood={mood} />
      <div className="relative z-10">
        <Outlet />
      </div>
      {ownBottomBar ? null : (
        <BottomBarFrame above={<MeetingSlot threadId={null} />}>
          <AskBar />
        </BottomBarFrame>
      )}
      <SearchOverlay />
      <MemoryDialog />
    </div>
  );
}
