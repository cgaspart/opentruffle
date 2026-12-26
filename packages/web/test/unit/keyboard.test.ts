import { describe, expect, it, vi } from 'vitest';
import { keyboardInset } from '../../src/lib/keyboard';
import { syncStandaloneViewport, type ViewportSyncWindow } from '../../src/lib/viewport';
import { composerMaxHeight } from '../../src/views/convo/Composer';

function makeWindow(overrides: Partial<ViewportSyncWindow> = {}) {
  const scrollTo = vi.fn();
  const canvasRect = vi.fn(() => ({ top: 0, left: 0, width: 951, height: 669 }) as DOMRect);
  const win: ViewportSyncWindow = {
    scrollX: 0,
    scrollY: 0,
    innerHeight: 669,
    visualViewport: { offsetTop: 0, scale: 1 },
    document: {
      activeElement: null,
      documentElement: { scrollHeight: 1400 },
      querySelectorAll: () => [{ getBoundingClientRect: canvasRect } as unknown as Element],
    },
    scrollTo,
    ...overrides,
  };
  return { win, scrollTo, canvasRect };
}

describe('keyboardInset', () => {
  it('is the part of the layout viewport an iOS keyboard covers', () => {
    expect(keyboardInset({ height: 552, offsetTop: 0, scale: 1 }, 852)).toBe(300);
    // Safari pans the visual viewport up to show the focused field.
    expect(keyboardInset({ height: 552, offsetTop: 40, scale: 1 }, 852)).toBe(260);
  });

  it('is 0 where the browser resizes the layout for the keyboard (Android)', () => {
    expect(keyboardInset({ height: 520, offsetTop: 0, scale: 1 }, 520)).toBe(0);
  });

  it('ignores pinch zoom, toolbar jitter and a missing visualViewport', () => {
    expect(keyboardInset({ height: 426, offsetTop: 100, scale: 2 }, 852)).toBe(0);
    expect(keyboardInset({ height: 830, offsetTop: 0, scale: 1 }, 852)).toBe(0);
    expect(keyboardInset(null, 852)).toBe(0);
  });
});

describe('syncStandaloneViewport', () => {
  it('nudges scroll synchronously at top of page without changing final scroll position', () => {
    const { win, scrollTo, canvasRect } = makeWindow({ scrollY: 0 });
    expect(syncStandaloneViewport(win)).toBe(true);
    expect(scrollTo.mock.calls).toEqual([
      [0, 1],
      [0, 0],
    ]);
    expect(canvasRect).toHaveBeenCalledTimes(1);
  });

  it('preserves scroll position when scrolled down (clamping to post-rotation maxY)', () => {
    const { win, scrollTo } = makeWindow({
      scrollY: 240,
      innerHeight: 669,
      document: {
        activeElement: null,
        documentElement: { scrollHeight: 1200 },
        querySelectorAll: () => [],
      },
    });
    expect(syncStandaloneViewport(win)).toBe(true);
    expect(scrollTo.mock.calls).toEqual([
      [0, 239],
      [0, 240],
    ]);
  });

  it('resets stranded visualViewport offsetTop on non-scrollable views', () => {
    const { win, scrollTo } = makeWindow({
      scrollY: 0,
      innerHeight: 669,
      visualViewport: { offsetTop: 82, scale: 1 },
      document: {
        activeElement: null,
        documentElement: { scrollHeight: 669 },
        querySelectorAll: () => [],
      },
    });
    expect(syncStandaloneViewport(win)).toBe(true);
    expect(scrollTo.mock.calls).toEqual([[0, 0]]);
  });

  it('skips resync while pinch-zoomed or editing an input', () => {
    const zoomed = makeWindow({ visualViewport: { offsetTop: 0, scale: 1.5 } });
    expect(syncStandaloneViewport(zoomed.win)).toBe(false);
    expect(zoomed.scrollTo).not.toHaveBeenCalled();

    const editing = makeWindow({
      document: {
        activeElement: { tagName: 'TEXTAREA' } as Element,
        documentElement: { scrollHeight: 1400 },
        querySelectorAll: () => [],
      },
    });
    expect(syncStandaloneViewport(editing.win)).toBe(false);
    expect(editing.scrollTo).not.toHaveBeenCalled();
  });
});

describe('composerMaxHeight', () => {
  it('uses 38% of roomy viewports and keeps messages visible on short unfolded landscape + keyboard', () => {
    expect(composerMaxHeight(900)).toBe(342);
    expect(composerMaxHeight(620)).toBe(236);
    // iPhone Duo unfolded landscape (~585px) with ~280px iOS keyboard leaves ~305px visible.
    const short = composerMaxHeight(305);
    expect(short).toBeLessThanOrEqual(100);
    expect(short).toBeGreaterThanOrEqual(64);
    // Even on an extremely tight visual viewport, keep at least ~2 lines editable.
    expect(composerMaxHeight(200)).toBe(64);
  });
});
