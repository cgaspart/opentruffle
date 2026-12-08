import { describe, expect, it } from 'vitest';
import {
  adapterDepths,
  BASE_GREY,
  colourIntensity,
  hexToRgb,
  mixHex,
  ORB_STOPS,
  orbColors,
  rgbToHex,
} from '../../src/views/dream/palette.ts';

describe('palette maths', () => {
  it('parses and prints hex colours', () => {
    expect(hexToRgb('#ff8000')).toEqual({ r: 255, g: 128, b: 0 });
    expect(hexToRgb('FF8000')).toEqual({ r: 255, g: 128, b: 0 });
    expect(hexToRgb('#fff')).toBeNull();
    expect(hexToRgb('nope')).toBeNull();
    expect(rgbToHex({ r: 255, g: 128, b: 0 })).toBe('#ff8000');
    expect(rgbToHex({ r: 300, g: -4, b: 15.6 })).toBe('#ff0010');
  });

  it('mixes linearly and tolerates bad input', () => {
    expect(mixHex('#000000', '#ffffff', 0)).toBe('#000000');
    expect(mixHex('#000000', '#ffffff', 1)).toBe('#ffffff');
    expect(mixHex('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mixHex('#000000', '#ffffff', 7)).toBe('#ffffff');
    expect(mixHex('bad', '#123456', 0.3)).toBe('#123456');
    expect(mixHex('#123456', 'bad', 0.3)).toBe('#123456');
  });
});

describe('orbColors', () => {
  it('paints the base orb grey without a palette', () => {
    expect(orbColors(null)).toEqual([...BASE_GREY]);
    expect(orbColors([])).toEqual([...BASE_GREY]);
    expect(orbColors(['not-a-colour'])).toEqual([...BASE_GREY]);
    expect(orbColors(['#ff0000'], 0)).toEqual([...BASE_GREY]);
  });

  it('cycles the palette to four stops', () => {
    const c = orbColors(['#ff0000', '#0000ff'], 99);
    expect(c).toHaveLength(ORB_STOPS);
    expect(c).toEqual(['#ff0000', '#0000ff', '#ff0000', '#0000ff']);
  });

  it('gains colour with depth', () => {
    expect(colourIntensity(0)).toBe(0);
    expect(colourIntensity(1)).toBeCloseTo(0.45);
    expect(colourIntensity(3)).toBeCloseTo(0.67);
    expect(colourIntensity(50)).toBe(1);
    const distance = (hex: string) => {
      const a = hexToRgb(hex)!;
      const n = hexToRgb('#aaa7b8')!;
      return Math.abs(a.r - n.r) + Math.abs(a.g - n.g) + Math.abs(a.b - n.b);
    };
    const shallow = orbColors(['#ff2200'], 1)[0]!;
    const deep = orbColors(['#ff2200'], 6)[0]!;
    expect(distance(deep)).toBeGreaterThan(distance(shallow));
    expect(orbColors(['#ff2200'], 6)[0]).toBe('#ff2200');
  });
});

describe('adapterDepths', () => {
  it('walks the parent chain', () => {
    const d = adapterDepths([
      { id: 'c', parent_id: 'b' },
      { id: 'a', parent_id: null },
      { id: 'b', parent_id: 'a' },
      { id: 'x', parent_id: 'gone' },
    ]);
    expect(Object.fromEntries(d)).toEqual({ a: 1, b: 2, c: 3, x: 1 });
  });

  it('cuts cycles', () => {
    const d = adapterDepths([
      { id: 'a', parent_id: 'b' },
      { id: 'b', parent_id: 'a' },
    ]);
    expect(d.get('a')).toBeGreaterThan(0);
    expect(d.get('b')).toBeGreaterThan(0);
  });
});
