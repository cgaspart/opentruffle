import { describe, expect, it } from 'vitest';
import { keyboardInset } from '../../src/lib/keyboard';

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
