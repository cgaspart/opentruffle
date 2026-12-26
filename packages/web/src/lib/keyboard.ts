import { useEffect } from 'react';

/** Below this the gap is browser chrome settling, not a keyboard. */
const MIN_KEYBOARD_PX = 60;

/**
 * How much of the layout viewport's bottom the on-screen keyboard covers. Android Chrome honours
 * `interactive-widget=resizes-content` (index.html) and shrinks the layout viewport, so this is 0
 * there; iOS Safari keeps the layout viewport and only shrinks (and pans) the visual viewport, so
 * fixed bottom UI would sit under the keyboard. A pinch-zoomed page also shrinks the visual
 * viewport: that is not a keyboard.
 */
export function keyboardInset(
  v: { height: number; offsetTop: number; scale: number } | null | undefined,
  layoutHeight: number,
): number {
  if (!v || Math.abs(v.scale - 1) > 0.01) return 0;
  const inset = Math.round(layoutHeight - v.height - v.offsetTop);
  return inset >= MIN_KEYBOARD_PX ? inset : 0;
}

let activeKeyboardWatchers = 0;

/**
 * Keeps `--keyboard-inset` on <html> at the keyboard's height (0 without one), so fixed bottom UI
 * (the bottom bar, Convo's message list, dialogs, CardFocus) can stay above it. Safe to call in
 * multiple mounted components; only the last unmount removes the CSS variable.
 */
export function useKeyboardInset(): void {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    activeKeyboardWatchers += 1;
    const root = document.documentElement;
    let last = -1;
    let raf = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const clearPending = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      while (timers.length > 0) clearTimeout(timers.pop());
    };
    const update = () => {
      const inset = keyboardInset(vv, window.innerHeight);
      if (inset === last) return;
      last = inset;
      root.style.setProperty('--keyboard-inset', `${inset}px`);
    };
    // During iOS orientation changes, innerHeight and visualViewport.height can update on different
    // frames; re-check once the rotation animation settles so a transient delta never sticks.
    const onOrientation = () => {
      clearPending();
      update();
      raf = requestAnimationFrame(() => {
        raf = 0;
        update();
      });
      timers.push(setTimeout(update, 180));
      timers.push(setTimeout(update, 380));
    };
    update();
    const orientation = window.screen?.orientation;
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', onOrientation);
    orientation?.addEventListener?.('change', onOrientation);
    return () => {
      clearPending();
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', onOrientation);
      orientation?.removeEventListener?.('change', onOrientation);
      activeKeyboardWatchers -= 1;
      if (activeKeyboardWatchers <= 0) {
        activeKeyboardWatchers = 0;
        root.style.removeProperty('--keyboard-inset');
      }
    };
  }, []);
}
