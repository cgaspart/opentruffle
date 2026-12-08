import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  compareLabels,
  MAX_CAMERA_RATIO,
  PUSH_FILL,
  placeLabels,
  pushReach,
  shouldPopFocus,
  usableSide,
  zoomedChild,
} from '../../src/views/map/camera.ts';
import { ItemCard } from '../../src/views/map/items.tsx';
import { fitConstellation, layoutConstellation, MIN_FIT_SCALE, overlaps } from '../../src/views/map/layout.ts';
import { buildIndex, subtreePoints } from '../../src/views/map/model.ts';
import { MoodboardCollage } from '../../src/views/map/RichItems.tsx';
import { previewLine, repeatsTitle } from '../../src/views/map/rich.ts';
import { item, sampleMap } from './fixtures.ts';

/** Visual QA regressions on the Map (labels, zoom, constellation cards, mood boards). */

const SHA = (c: string) => c.repeat(64);

describe('mood board collage', () => {
  it('sizes every image to its tile (an in-flow-less relative span collapsed to 0px)', () => {
    for (const layout of ['collage', 'grid'] as const) {
      const html = renderToStaticMarkup(h(MoodboardCollage, { ids: [SHA('a'), SHA('b'), SHA('c')], layout }));
      const spans = [...html.matchAll(/<span class="([^"]*)" data-testid="moodboard-image"/g)].map((m) => m[1]!);
      expect(spans).toHaveLength(3);
      for (const cls of spans) {
        const classes = cls.split(/\s+/);
        expect(classes).toContain('absolute');
        expect(classes).toContain('inset-0');
        expect(classes).not.toContain('relative');
      }
    }
    const strip = renderToStaticMarkup(h(MoodboardCollage, { ids: [SHA('a'), SHA('b')], strip: true }));
    expect(strip).not.toMatch(/class="relative[^"]*" data-testid="moodboard-image"/);
  });
});

describe('cluster label collisions', () => {
  const area = { left: 0, top: 0, right: 1000, bottom: 800 };
  const box = (id: string, x: number, y: number, w = 160, h = 36) => ({ id, x, y, w, h });

  it('hides a label that would overlap a more important one', () => {
    const placed = placeLabels([box('big', 500, 400), box('small', 540, 410), box('apart', 500, 480)], area);
    expect([...placed.keys()]).toEqual(['big', 'apart']);
  });

  it('never leaves two placed labels overlapping, however crowded', () => {
    const boxes = Array.from({ length: 12 }, (_, i) => box(`c${i}`, 380 + (i % 4) * 60, 380 + Math.floor(i / 4) * 30));
    const placed = [...placeLabels(boxes, area).entries()];
    expect(placed.length).toBeGreaterThan(1);
    expect(placed.length).toBeLessThan(12);
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        const a = placed[i]![1];
        const b = placed[j]![1];
        expect(Math.abs(a.x - b.x) >= 160 || Math.abs(a.y - b.y) >= 36, `${placed[i]![0]} / ${placed[j]![0]}`).toBe(
          true,
        );
      }
    }
  });

  it('keeps labels inside the area (not under the breadcrumb row or off the edge)', () => {
    const placed = placeLabels([box('edge', -5, 30)], { left: 6, top: 72, right: 393, bottom: 752 });
    expect(placed.get('edge')).toEqual({ x: 86, y: 90 });
  });

  it('ranks the ask focus, then settled labels, then shallow and big clusters first', () => {
    const r = (id: string, depth: number, size: number, opacity = 1) => ({ id, depth, size, opacity });
    const sorted = [r('sub', 1, 50), r('small', 0, 2), r('big', 0, 40), r('fading', 0, 99, 0.2), r('asked', 1, 1)]
      .sort((a, b) => compareLabels(a, b, 'asked'))
      .map((x) => x.id);
    expect(sorted).toEqual(['asked', 'big', 'small', 'sub', 'fading']);
  });
});

describe('manual zoom never traps the breadcrumb', () => {
  it('pops a focus handed over at a wide ratio before the camera hits its zoom-out limit', () => {
    // Pushed at ratio ~1.1 (an oversized sub-cluster): 1.1 * POP_ZOOM_OUT is past the limit.
    expect(shouldPopFocus(MAX_CAMERA_RATIO, 1.1)).toBe(true);
    expect(shouldPopFocus(MAX_CAMERA_RATIO * 0.92, 1.1)).toBe(true);
    // ...but not anywhere near the framing itself.
    expect(shouldPopFocus(1.2, 1.1)).toBe(false);
    // A focus framed right at the limit pops once zoomed all the way out past it.
    expect(shouldPopFocus(MAX_CAMERA_RATIO, 2.4)).toBe(true);
    expect(shouldPopFocus(2.4, 2.4)).toBe(false);
  });

  it('only pushes into a sub-cluster when zooming at its dots, not at empty space in its circle', () => {
    const band = { width: 1000, height: 800, top: 72, bottom: 100 };
    const side = usableSide(band);
    const kids = [{ id: 'giant', x: 500, y: 386, radiusPx: side * 0.9 }];
    expect(side * 0.9).toBeGreaterThan(side * PUSH_FILL);
    // Its dots are far from the band centre.
    const dots = [{ x: 120, y: 120 }];
    const near = (_id: string, at: { x: number; y: number }, within: number) =>
      dots.some((d) => Math.hypot(d.x - at.x, d.y - at.y) <= within);
    expect(zoomedChild(kids, band, null, near)).toBeNull();
    expect(zoomedChild(kids, band, { x: 140, y: 130 }, near)).toBe('giant');
    expect(pushReach(100)).toBe(70);
    expect(pushReach(10)).toBe(48);
  });

  it('knows the points under every cluster', () => {
    const index = buildIndex(sampleMap());
    expect(subtreePoints(index, 'work').map((p) => p[0])).toEqual(['i1', 'i2', 'i3', 'i4', 'i5', 'i6']);
    expect(subtreePoints(index, 'press').map((p) => p[0])).toEqual(['i1', 'i2', 'i3', 'i4']);
    expect(subtreePoints(index, 'nope')).toEqual([]);
  });
});

describe('constellation fits the free band', () => {
  const card = { w: 154, h: 104 };

  it('shrinks a large leaf until every card is inside the bounds, without overlaps', () => {
    const bounds = { halfW: 172, halfH: 320 };
    const seeds = Array.from({ length: 19 }, (_, i) => ({ id: `s${i}`, x: Math.cos(i) * 80, y: Math.sin(i) * 80 }));
    // Without fitting, a phone-sized band overflows.
    const raw = [...layoutConstellation(seeds, card, bounds).values()];
    expect(raw.some((p) => Math.abs(p.x) + card.w / 2 > bounds.halfW + 0.5)).toBe(true);
    const { pos, scale } = fitConstellation(seeds, card, bounds);
    expect(scale).toBeLessThan(1);
    expect(scale).toBeGreaterThanOrEqual(MIN_FIT_SCALE);
    const pts = [...pos.values()];
    const scaled = { w: card.w * scale, h: card.h * scale };
    for (const p of pts) {
      expect(Math.abs(p.x) + scaled.w / 2).toBeLessThanOrEqual(bounds.halfW + 1e-6);
      expect(Math.abs(p.y) + scaled.h / 2).toBeLessThanOrEqual(bounds.halfH + 1e-6);
    }
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) expect(overlaps(pts[i]!, pts[j]!, scaled)).toBe(false);
    }
  });

  it('leaves a leaf that fits at full size', () => {
    const seeds = [
      { id: 'a', x: -50, y: 0 },
      { id: 'b', x: 50, y: 0 },
    ];
    const { scale } = fitConstellation(seeds, card, { halfW: 600, halfH: 300 });
    expect(scale).toBe(1);
  });

  it('stops shrinking at the minimum scale', () => {
    const seeds = Array.from({ length: 120 }, (_, i) => ({ id: `t${i}`, x: 0, y: 0 }));
    expect(fitConstellation(seeds, card, { halfW: 172, halfH: 300 }).scale).toBe(MIN_FIT_SCALE);
  });
});

describe('card text', () => {
  it('drops a preview that only repeats the title', () => {
    expect(repeatsTitle({ title: 'Maya prefers vegetarian dishes.', preview: 'Maya prefers vegetarian dishes.' })).toBe(
      true,
    );
    expect(
      repeatsTitle({
        title: 'Calendar event: 1:1 with Priya',
        preview: 'Calendar event: 1:1 with Priya When: Tue, Dec 1, 10:00 AM',
      }),
    ).toBe(true);
    expect(
      repeatsTitle({ title: 'A long memory that got cut sho…', preview: 'A long memory that got cut short here.' }),
    ).toBe(true);
    // A short title opening a longer preview says something new.
    expect(repeatsTitle({ title: 'Notes', preview: 'Notes from Monday' })).toBe(false);
    expect(previewLine({ title: 'Same', preview: 'Same' })).toBeNull();
    expect(previewLine({ title: 'Venue options', preview: 'Let us visit the second' })).toBe('Let us visit the second');
  });

  it('keeps whole lines on cards: clamped spans never shrink, the picture takes what is left', () => {
    const now = Date.now();
    const text = renderToStaticMarkup(
      h(ItemCard, {
        item: item({ id: 't', title: 'Priya Raman: hello', preview: 'Maya: hi there' }),
        now,
        compact: true,
      }),
    );
    expect(text).toMatch(/class="shrink-0 [^"]*line-clamp-2[^"]*" data-testid="card-title"/);
    // The phone's card has room for one preview line.
    expect(text).toMatch(/class="shrink-0 [^"]*line-clamp-1[^"]*" data-testid="card-preview"/);
    const wide = renderToStaticMarkup(
      h(ItemCard, { item: item({ id: 't', title: 'Priya Raman: hello', preview: 'Maya: hi there' }), now }),
    );
    expect(wide).toMatch(/line-clamp-2[^"]*" data-testid="card-preview"/);

    const image = renderToStaticMarkup(
      h(ItemCard, {
        item: item({ id: 'i', item_type: 'image', title: 'kitchen-tile-sample.jpg', thumb_id: SHA('e') }),
        now,
      }),
    );
    expect(image).toMatch(/class="[^"]*min-h-0[^"]*flex-1[^"]*" data-testid="card-thumb"/);
    expect(image).toMatch(/class="shrink-0 [^"]*line-clamp-1[^"]*" data-testid="card-title"/);

    const memory = renderToStaticMarkup(
      h(ItemCard, { item: item({ id: 'm', item_type: 'memory', title: 'Same words', preview: 'Same words' }), now }),
    );
    expect(memory).not.toContain('card-preview');
  });
});
