import { describe, expect, it } from 'vitest';
import {
  CONSTELLATION_HIDE_BELOW,
  constellationScale,
  FOCUS_FILL,
  fitRatio,
  flightDuration,
  HOME_LABEL_ROOM,
  HOME_MARGIN,
  homeRatio,
  LABEL_CLEARANCE,
  LABEL_LIFT_UNTIL,
  LABEL_MIN_RADIUS,
  labelLift,
  labelOpacity,
  MAX_CAMERA_RATIO,
  MIN_CAMERA_RATIO,
  POP_ZOOM_OUT,
  PUSH_FILL,
  radiusAt,
  shouldPopFocus,
  usableSide,
  zoomedChild,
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

describe('labelLift (a label never hides the cluster it names)', () => {
  const H = 36;

  it('puts the pill of a small cluster wholly above its dots', () => {
    for (const radiusPx of [0, 4, 17, 40, H * LABEL_LIFT_UNTIL]) {
      // The pill's bottom edge clears the top of the cluster's circle.
      const bottomAboveCentre = labelLift(radiusPx, H) - H / 2;
      expect(bottomAboveCentre).toBeCloseTo(radiusPx + LABEL_CLEARANCE);
    }
  });

  it('eases back to the centre as the cluster outgrows the pill', () => {
    const until = H * LABEL_LIFT_UNTIL;
    let last = labelLift(until, H);
    for (let r = until + 6; r <= until * 2; r += 6) {
      const lift = labelLift(r, H);
      expect(lift).toBeLessThanOrEqual(last);
      last = lift;
    }
    expect(labelLift(until * 2, H)).toBe(0);
    expect(labelLift(1000, H)).toBe(0);
  });

  it('scales with the pill (sub-cluster labels are shorter) and tolerates bad input', () => {
    expect(labelLift(20, 28)).toBeCloseTo(20 + 14 + LABEL_CLEARANCE);
    expect(labelLift(Number.NaN, H)).toBeCloseTo(H / 2 + LABEL_CLEARANCE);
    expect(labelLift(-5, H)).toBeCloseTo(H / 2 + LABEL_CLEARANCE);
    // Not measured yet: nothing to lift.
    expect(labelLift(20, 0)).toBe(0);
  });
});

describe('homeRatio (the whole map between the breadcrumb and the Ask bar)', () => {
  it('zooms out just enough for a tall map to fit the free band', () => {
    // 1440x900: sigma fits a tall map to 820px (40px stage padding) at ratio 1.
    const room = 900 - (72 + HOME_LABEL_ROOM) - (100 + HOME_MARGIN);
    const ratio = homeRatio(820, room);
    expect(820 / ratio).toBeCloseTo(room);
    expect(ratio).toBeGreaterThan(1);
  });

  it('leaves a map bound by the width alone (it is short enough already)', () => {
    // A phone: the map is 538px tall at ratio 1 and the free band has more room than that.
    expect(homeRatio(538, 852 - (72 + HOME_LABEL_ROOM) - (100 + HOME_MARGIN))).toBe(1);
  });

  it('stays within the camera limits and tolerates degenerate maps', () => {
    expect(homeRatio(0, 600)).toBe(1);
    expect(homeRatio(Number.NaN, 600)).toBe(1);
    expect(homeRatio(820, -50)).toBeLessThanOrEqual(MAX_CAMERA_RATIO);
    expect(homeRatio(820, 0)).toBe(MAX_CAMERA_RATIO);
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
  it('pops the breadcrumb once zoomed well out past the focus framing', () => {
    expect(shouldPopFocus(0.1, 0.1)).toBe(false);
    expect(shouldPopFocus(0.1 * POP_ZOOM_OUT * 0.99, 0.1)).toBe(false);
    expect(shouldPopFocus(0.1 * POP_ZOOM_OUT * 1.01, 0.1)).toBe(true);
    // No usable framing: never pop.
    expect(shouldPopFocus(5, 0)).toBe(false);
    expect(shouldPopFocus(5, Number.NaN)).toBe(false);
  });

  it('does not pop a cluster framed into a band shrunk by the answer sheet', () => {
    // 1440x800 with a ~368px sheet: the framing fills a 252px band. It is still the framing, so
    // a reduced-motion jump (or the first pan after the flight) must not pop it.
    const band = { width: 1440, height: 800, top: 72, bottom: 476 };
    const framedRatio = fitRatio(100, { width: 1440, height: 800 }, { reserved: band.top + band.bottom });
    expect(usableSide(band)).toBe(252);
    expect(shouldPopFocus(framedRatio, framedRatio)).toBe(false);
    expect(shouldPopFocus(framedRatio * 1.3, framedRatio)).toBe(false);
  });

  it('hands the breadcrumb to a sub-cluster that fills the free band', () => {
    const band = { width: 1000, height: 800, top: 72, bottom: 100 };
    const side = usableSide(band);
    const cx = 500;
    const cy = 72 + (800 - 172) / 2;
    expect(zoomedChild([], band)).toBeNull();
    // Too small.
    expect(zoomedChild([{ id: 'a', x: cx, y: cy, radiusPx: side * PUSH_FILL * 0.9 }], band)).toBeNull();
    // Big, but the band centre is outside it.
    expect(zoomedChild([{ id: 'a', x: cx + side, y: cy, radiusPx: side * 0.5 }], band)).toBeNull();
    expect(
      zoomedChild(
        [
          { id: 'far', x: cx + 100, y: cy, radiusPx: side * 0.6 },
          { id: 'near', x: cx - 10, y: cy, radiusPx: side * 0.35 },
          { id: 'bad', x: cx, y: cy, radiusPx: Number.POSITIVE_INFINITY },
        ],
        band,
      ),
    ).toBe('near');
  });

  it('aims at the mouse pointer when there is one', () => {
    const band = { width: 1000, height: 800, top: 72, bottom: 100 };
    const kids = [
      { id: 'centre', x: 500, y: 386, radiusPx: 220 },
      { id: 'corner', x: 150, y: 150, radiusPx: 220 },
    ];
    expect(zoomedChild(kids, band)).toBe('centre');
    expect(zoomedChild(kids, band, { x: 120, y: 140 })).toBe('corner');
    expect(zoomedChild(kids, band, { x: 990, y: 790 })).toBeNull();
  });

  it('pushes well before it would pop again (no flip-flopping)', () => {
    // A framing fills FOCUS_FILL / 2 of the side; popping happens POP_ZOOM_OUT times further out.
    expect(PUSH_FILL).toBeGreaterThan(FOCUS_FILL / 2 / POP_ZOOM_OUT);
    expect(PUSH_FILL).toBeLessThan(FOCUS_FILL / 2);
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
