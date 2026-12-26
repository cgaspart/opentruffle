import { useEffect } from 'react';
import { isStandalone } from './platform';

export interface ViewportSyncWindow {
  scrollX: number;
  scrollY: number;
  innerHeight: number;
  visualViewport: { offsetTop: number; scale: number } | null | undefined;
  document: {
    activeElement: Element | null;
    documentElement: { scrollHeight: number };
    querySelectorAll(selector: string): Iterable<Element>;
  };
  scrollTo(x: number, y: number): void;
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return (el as HTMLElement).isContentEditable === true;
}

/**
 * Forces iOS WebKit's `WKScrollView` / `ScrollingTreeFixedNode` to recompute fixed and sticky
 * viewport bounds after an orientation change in standalone PWA mode (WebKit #236445 / #210009)
 * without hiding the page, dropping focus, or changing the user's scroll position.
 */
export function syncStandaloneViewport(win: ViewportSyncWindow): boolean {
  const vv = win.visualViewport;
  if (vv && Math.abs(vv.scale - 1) > 0.01) return false;
  if (isEditableElement(win.document.activeElement)) return false;

  const x = win.scrollX;
  const rawY = win.scrollY;
  const maxY = Math.max(0, win.document.documentElement.scrollHeight - win.innerHeight);
  const y = Math.min(maxY, Math.max(0, rawY));

  if (maxY >= 1) {
    // Synchronous 1px nudge within a single turn (never painted mid-nudge) ensures WKScrollView
    // emits a contentOffset transition even when already at y = 0, flushing fixed/sticky rects.
    const nudge = y > 0 ? y - 1 : 1;
    win.scrollTo(x, nudge);
    win.scrollTo(x, y);
  } else if (rawY !== 0 || (vv?.offsetTop ?? 0) !== 0) {
    win.scrollTo(x, 0);
  }

  for (const el of win.document.querySelectorAll('.ot-canvas')) {
    el.getBoundingClientRect();
  }
  return true;
}

/**
 * Re-synchronises fixed-layer geometry when an installed standalone PWA rotates or returns from
 * background/bfcache (e.g. iPhone Duo flipping between portrait's top status pill and landscape's
 * side status pill).
 */
export function useStandaloneViewportSync(): void {
  useEffect(() => {
    if (!isStandalone()) return;
    let raf = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];

    const clearPending = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      while (timers.length > 0) clearTimeout(timers.pop());
    };

    const schedule = () => {
      clearPending();
      raf = requestAnimationFrame(() => {
        raf = 0;
        syncStandaloneViewport(window);
      });
      // iOS rotation animations complete asynchronously (~200–350ms); resync once settled.
      timers.push(setTimeout(() => syncStandaloneViewport(window), 200));
      timers.push(setTimeout(() => syncStandaloneViewport(window), 400));
    };

    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) schedule();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') schedule();
    };

    const orientation = window.screen?.orientation;
    orientation?.addEventListener?.('change', schedule);
    window.addEventListener('orientationchange', schedule);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearPending();
      orientation?.removeEventListener?.('change', schedule);
      window.removeEventListener('orientationchange', schedule);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
}
