import { describe, expect, it } from 'vitest';
import {
  CONSTELLATION_HIDE_BELOW,
  constellationScale,
  FOCUS_FILL,
  fitRatio,
  flightDuration,
  LABEL_MIN_RADIUS,
  labelOpacity,
  MAX_CAMERA_RATIO,
  MIN_CAMERA_RATIO,
  radiusAt,
  shouldPopFocus,
} from '../../src/views/map/camera.ts';
import { depthOffsets, depthScale, layoutConstellation, overlaps, tiltFor } from '../../src/views/map/layout.ts';
import { buildIndex, labelCandidates } from '../../src/views/map/model.ts';
import { sampleMap } from './fixtures.ts';

describe('fitRatio (zoom to a cluster)', () => {
  const vp = { width: 1000, height: 800 };

  it('makes the cluster fill the smaller side', () => {
    const r1 = 40; // px at ratio 1
    const ratio = fitRatio(r1, vp);
    expect(radiusAt(r1, ratio)).toBeCloseTo((800 * FOCUS_FILL) / 2);
  });

  it('accounts for the space kept for the breadcrumb and Ask bar', () => {
    const ratio = fitRatio(40, vp, { reserved: 200 });
    expect(radiusAt(40, ratio)).toBeCloseTo((600 * FOCUS_FILL) / 2);
  });

  it('clamps to the camera limits and tolerates degenerate radii', () => {
    expect(fitRatio(1e-9, vp)).toBe(MIN_CAMERA_RATIO);
    expect(fitRatio(1e9, vp)).toBe(MAX_CAMERA_RATIO);
    expect(fitRatio(0, vp)).toBe(1);
    expect(fitRatio(Number.NaN, vp)).toBe(1);
  });
});

describe('labelOpacity (fading by zoom level)', () => {
  const base = { viewportMin: 800, focusDepth: -1 };

  it('always shows the level just below the focus while it is not too big', () => {
    expect(labelOpacity({ ...base, radiusPx: 5, depth: 0, hasChildren: true })).toBe(1);
  });

  it('fades sub-cluster labels in as their cluster grows on screen', () => {
    const at = (radiusPx: number) => labelOpacity({ ...base, radiusPx, depth: 1, hasChildren: false });
    expect(at(LABEL_MIN_RADIUS - 1)).toBe(0);
    expect(at(LABEL_MIN_RADIUS * 1.3)).toBeGreaterThan(0);
    expect(at(LABEL_MIN_RADIUS * 1.3)).toBeLessThan(1);
    expect(at(LABEL_MIN_RADIUS * 2)).toBe(1);
  });

  it('fades a parent out once it fills the screen, handing over to its children', () => {
    const at = (radiusPx: number, hasChildren: boolean) => labelOpacity({ ...base, radiusPx, depth: 0, hasChildren });
    expect(at(200, true)).toBe(1);
    expect(at(800 * 0.6, true)).toBe(0);
    expect(at(800 * 0.6, false)).toBe(1);
  });

  it('hides the focus and its ancestors (the breadcrumb names them)', () => {
    expect(labelOpacity({ viewportMin: 800, focusDepth: 1, radiusPx: 300, depth: 1, hasChildren: true })).toBe(0);
    expect(labelOpacity({ viewportMin: 800, focusDepth: 1, radiusPx: 10, depth: 2, hasChildren: false })).toBe(1);
  });
});

describe('labelCandidates', () => {
  const index = buildIndex(sampleMap());
  it('labels roots and their children at All', () => {
    expect(labelCandidates(index, null).map((c) => c.id)).toEqual(['work', 'home', 'launch', 'hiring']);
  });
  it('labels the focus subtree two levels deep', () => {
    expect(labelCandidates(index, 'work').map((c) => c.id)).toEqual(['launch', 'hiring', 'press']);
    expect(labelCandidates(index, 'press')).toEqual([]);
  });
});

describe('zoom behaviour', () => {
  it('pops the breadcrumb once the focused cluster is small on screen', () => {
    expect(shouldPopFocus(300, 800)).toBe(false);
    expect(shouldPopFocus(100, 800)).toBe(true);
  });

  it('scales constellation cards with the zoom, within limits', () => {
    expect(constellationScale(0.1, 0.1)).toBe(1);
    expect(constellationScale(0.1, 0.2)).toBe(0.5);
    expect(constellationScale(0.1, 0.01)).toBe(1.6);
    expect(constellationScale(0.1, 0.3)).toBeLessThan(CONSTELLATION_HIDE_BELOW);
  });

  it('flies longer for bigger zoom changes and not at all with reduced motion', () => {
    expect(flightDuration(1, 1, false)).toBe(420);
    expect(flightDuration(1, 1 / 64, false)).toBeGreaterThan(flightDuration(1, 1 / 4, false));
    expect(flightDuration(1, 1e-6, false)).toBe(1100);
    expect(flightDuration(1, 0.01, true)).toBe(0);
  });
});

describe('layoutConstellation', () => {
  const card = { w: 160, h: 100 };
  const bounds = { halfW: 600, halfH: 360 };

  it('returns nothing for no items', () => {
    expect(layoutConstellation([], card, bounds).size).toBe(0);
  });

  it('separates stacked items into non-overlapping cards', () => {
    const seeds = Array.from({ length: 24 }, (_, i) => ({ id: `s${i}`, x: 0, y: 0 }));
    const out = layoutConstellation(seeds, card, bounds);
    expect(out.size).toBe(24);
    const pts = [...out.values()];
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) expect(overlaps(pts[i]!, pts[j]!, card)).toBe(false);
    }
  });

  it('keeps neighbours roughly where the map put them', () => {
    const out = layoutConstellation(
      [
        { id: 'left', x: -300, y: 0 },
        { id: 'right', x: 300, y: 0 },
        { id: 'top', x: 0, y: -200 },
      ],
      card,
      bounds,
    );
    expect(out.get('left')!.x).toBeLessThan(out.get('right')!.x);
    expect(out.get('top')!.y).toBeLessThan(out.get('left')!.y);
  });

  it('stays inside the bounds when the cards fit', () => {
    const seeds = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, x: Math.cos(i) * 900, y: Math.sin(i) * 900 }));
    for (const p of layoutConstellation(seeds, card, bounds).values()) {
      expect(Math.abs(p.x)).toBeLessThanOrEqual(bounds.halfW - card.w / 2 + 1e-6);
      expect(Math.abs(p.y)).toBeLessThanOrEqual(bounds.halfH - card.h / 2 + 1e-6);
    }
  });

  it('is deterministic whatever the input order', () => {
    const seeds = Array.from({ length: 15 }, (_, i) => ({ id: `q${i}`, x: (i % 3) * 5, y: Math.floor(i / 3) * 5 }));
    const a = layoutConstellation(seeds, card, bounds);
    const b = layoutConstellation([...seeds].reverse(), card, bounds);
    expect([...a.entries()].sort()).toEqual([...b.entries()].sort());
  });

  it('handles items without coordinates', () => {
    const out = layoutConstellation(
      [
        { id: 'a', x: Number.NaN, y: Number.NaN },
        { id: 'b', x: 0, y: 0 },
      ],
      card,
      bounds,
    );
    expect(overlaps(out.get('a')!, out.get('b')!, card)).toBe(false);
  });
});

describe('parallax depth', () => {
  it('normalises z over the constellation', () => {
    const d = depthOffsets(
      [
        { id: 'far', z: 0 },
        { id: 'mid', z: 5 },
        { id: 'near', z: 10 },
      ],
      100,
    );
    expect(d.get('far')).toBe(-100);
    expect(d.get('mid')).toBe(0);
    expect(d.get('near')).toBe(100);
  });

  it('flattens equal depths and gives a stable pseudo-depth without z', () => {
    const d = depthOffsets([
      { id: 'a', z: 3 },
      { id: 'b', z: 3 },
      { id: 'c', z: null },
    ]);
    expect(d.get('a')).toBe(0);
    expect(d.get('b')).toBe(0);
    expect(depthOffsets([{ id: 'c', z: null }]).get('c')).toBe(d.get('c'));
    expect(Math.abs(d.get('c')!)).toBeLessThanOrEqual(120 * 0.6);
  });

  it('makes nearer cards slightly larger and tilts toward the pointer', () => {
    expect(depthScale(120)).toBeGreaterThan(depthScale(-120));
    expect(tiltFor(0, 0)).toEqual({ rx: 0, ry: 0 });
    expect(tiltFor(1, -1)).toEqual({ rx: 4, ry: 4 });
    expect(tiltFor(5, 5)).toEqual({ rx: -4, ry: 4 });
  });
});
