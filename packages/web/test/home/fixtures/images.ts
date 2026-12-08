import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import type { AttachmentMeta } from '@opentruffle/shared';
import { encodePng } from '../../../src/lib/pwa-icons.ts';

/**
 * Deterministic picture fixtures for media and moodboard cards: soft painterly gradients rendered
 * to PNG at runtime, so the repo carries no binary images and screenshots stay stable.
 */

export interface FixtureImage {
  meta: AttachmentMeta;
  bytes: Buffer;
}

function hsl(h: number, s: number, l: number): [number, number, number] {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

/** A `w`×`h` scene: a sky gradient between two hues, a sun disc and two rolling hills. */
export function renderScene(w: number, h: number, hue: number): Uint8Array {
  const rgba = new Uint8Array(w * h * 4);
  const top = hsl(hue, 0.65, 0.78);
  const bottom = hsl((hue + 40) % 360, 0.7, 0.62);
  const sun = hsl((hue + 330) % 360, 0.9, 0.86);
  const hillA = hsl((hue + 150) % 360, 0.35, 0.42);
  const hillB = hsl((hue + 170) % 360, 0.3, 0.3);
  const sx = w * 0.68;
  const sy = h * 0.36;
  const sr = Math.min(w, h) * 0.13;
  for (let y = 0; y < h; y++) {
    const t = y / (h - 1);
    for (let x = 0; x < w; x++) {
      let c: [number, number, number] = [
        top[0] + (bottom[0] - top[0]) * t,
        top[1] + (bottom[1] - top[1]) * t,
        top[2] + (bottom[2] - top[2]) * t,
      ];
      const d = Math.hypot(x - sx, y - sy);
      if (d < sr) c = sun;
      else if (d < sr * 2.2) {
        const k = 0.35 * (1 - (d - sr) / (sr * 1.2));
        c = [c[0] + (sun[0] - c[0]) * k, c[1] + (sun[1] - c[1]) * k, c[2] + (sun[2] - c[2]) * k];
      }
      const ha = h * (0.68 + 0.08 * Math.sin((x / w) * Math.PI * 1.6 + hue / 50));
      const hb = h * (0.8 + 0.06 * Math.sin((x / w) * Math.PI * 2.4 + 1 + hue / 70));
      if (y > hb) c = hillB;
      else if (y > ha) c = hillA;
      const i = (y * w + x) * 4;
      rgba[i] = Math.round(c[0]);
      rgba[i + 1] = Math.round(c[1]);
      rgba[i + 2] = Math.round(c[2]);
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

export function fixtureImage(name: string, hue: number, w = 240, h = 180, createdAt = 0): FixtureImage {
  const png = encodePng(w, h, renderScene(w, h, hue), (d) => new Uint8Array(deflateSync(d, { level: 9 })));
  const bytes = Buffer.from(png);
  const id = createHash('sha256').update(bytes).digest('hex');
  return {
    bytes,
    meta: {
      id,
      mime: 'image/png',
      bytes: bytes.length,
      filename: `${name}.png`,
      caption: null,
      thumb_id: null,
      created_at: createdAt,
    },
  };
}

/** The pictures the fixture cards use, by name. */
export function fixtureImages() {
  return {
    sintra1: fixtureImage('sintra-1', 205, 320, 240),
    sintra2: fixtureImage('sintra-2', 18, 240, 240),
    sintra3: fixtureImage('sintra-3', 280, 240, 240),
    sintra4: fixtureImage('sintra-4', 120, 240, 240),
    coffee: fixtureImage('flat-white', 28, 320, 200),
    mood1: fixtureImage('mood-1', 340, 240, 240),
    mood2: fixtureImage('mood-2', 45, 200, 200),
    mood3: fixtureImage('mood-3', 190, 200, 200),
    mood4: fixtureImage('mood-4', 260, 200, 200),
    mood5: fixtureImage('mood-5', 95, 200, 200),
  };
}
