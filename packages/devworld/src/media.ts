import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import type { ProjectKey } from './persona.js';

/**
 * The devworld's images and documents (§7.3 "emails, Slack, calendar, images and conversations"):
 * tile samples, Lisbon photos and Atlas mockups drawn procedurally as small PNGs, plus a few
 * Markdown documents tied to the storylines. Deterministic (no seed): the same bytes, hence the
 * same content-addressed attachment ids, every time. The seeder uploads them through the box's
 * attachment store and attaches them to the side chats they belong to, so the Map shows them as
 * image and document items and Home's moodboard can reference them.
 */

export interface SeedMedia {
  /** Stable key (conversations reference media by it). */
  key: string;
  filename: string;
  mime: 'image/png' | 'text/markdown';
  bytes: Uint8Array;
  /** sha256 hex of `bytes`: the attachment id the box gives it (content-addressed store). */
  sha256: string;
  /** The caption the devworld's mock-llm scenario gives an image (null for documents). */
  caption: string | null;
  project: ProjectKey;
}

type Rgb = readonly [number, number, number];

// ---- a minimal PNG encoder (8-bit RGB, no interlace) ----------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** Encode an RGB image; `pixel` gives the colour at (x, y). */
export function encodePng(width: number, height: number, pixel: (x: number, y: number) => Rgb): Uint8Array {
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      raw.set([clamp(r), clamp(g), clamp(b)], row + 1 + x * 3);
    }
  }
  const header = new Uint8Array(13);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit, truecolour, deflate, no filter, no interlace
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(deflateSync(raw, { level: 9 }))),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
/** Deterministic per-cell jitter in [-1, 1] (a hash, not a PRNG stream). */
const jitter = (a: number, b: number) => {
  const h = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return (h - Math.floor(h)) * 2 - 1;
};
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

const W = 192;
const H = 128;

// ---- the pictures -------------------------------------------------------------------------------
/** Glossy green zellige: uneven 16 px squares, each its own shade, with a highlight. */
const zellige = encodePng(W, H, (x, y) => {
  const cx = Math.floor(x / 16);
  const cy = Math.floor(y / 16);
  if (x % 16 === 0 || y % 16 === 0) return [236, 230, 218]; // warm off-white grout
  const base: Rgb = [46 + 18 * jitter(cx, cy), 112 + 22 * jitter(cy, cx), 96 + 16 * jitter(cx + 3, cy)];
  const gloss = Math.max(0, 1 - Math.hypot((x % 16) - 5, (y % 16) - 5) / 6);
  return mix(base, [235, 245, 238], gloss * 0.55);
});

/** Matte white subway tile: 32×12 bricks in a running bond, light grey grout. */
const subway = encodePng(W, H, (x, y) => {
  const row = Math.floor(y / 12);
  const off = row % 2 ? 16 : 0;
  if (y % 12 === 0 || (x + off) % 32 === 0) return [198, 200, 204];
  const t = 240 + 6 * jitter(Math.floor((x + off) / 32), row);
  return [t, t, t - 3];
});

/** Alfama at dusk: sky, the Tagus, and terracotta roofs stepping down the hill. */
const alfama = encodePng(W, H, (x, y) => {
  const roofline = 52 + 22 * Math.abs(Math.sin(x / 23)) + (x / W) * 26;
  if (y < roofline) {
    if (y > 44 && y < 58 && x > 110) return [70, 120, 160]; // the river
    return mix([250, 196, 140], [120, 160, 210], y / 60);
  }
  const block = Math.floor(x / 14) + Math.floor(y / 10);
  if (y < roofline + 6) return [178 + 20 * jitter(block, 1), 82, 50];
  const wall: Rgb = block % 3 === 0 ? [242, 226, 196] : block % 3 === 1 ? [230, 210, 170] : [214, 186, 160];
  return x % 14 > 9 && y % 10 > 5 ? [60, 70, 90] : wall;
});

/** Tram 28 on a cobbled street: a yellow tram body with windows. */
const tram = encodePng(W, H, (x, y) => {
  if (y > 104) return (x + Math.floor(y / 4)) % 8 < 1 ? [120, 116, 108] : [170, 164, 150];
  const inTram = x > 30 && x < 162 && y > 30 && y < 100;
  if (!inTram) return mix([226, 232, 238], [200, 212, 222], y / 104);
  if (y > 40 && y < 62 && (x - 34) % 22 < 16) return [52, 64, 78]; // windows
  if (y > 90) return [40, 40, 44];
  return [246, 196, 34];
});

/** A Figma frame: the Atlas onboarding invite step (header, two fields, a primary button). */
const atlasInvite = encodePng(W, H, (x, y) => {
  if (x < 4 || x >= W - 4 || y < 4 || y >= H - 4) return [232, 234, 240];
  if (y < 22) return [24, 32, 64]; // header
  if (y > 34 && y < 46 && x > 20 && x < 140) return [208, 212, 224]; // "Invite your team"
  if ((y > 54 && y < 68) || (y > 74 && y < 88)) return x > 20 && x < 172 ? [246, 247, 250] : [255, 255, 255];
  if (y > 98 && y < 114 && x > 20 && x < 90) return [36, 52, 120]; // Ink 600 primary button
  return [255, 255, 255];
});

/** The empty state: an illustration circle and a short line of copy. */
const atlasEmpty = encodePng(W, H, (x, y) => {
  if (x < 4 || x >= W - 4 || y < 4 || y >= H - 4) return [232, 234, 240];
  if (y < 22) return [24, 32, 64];
  if (Math.hypot(x - 96, y - 62) < 22) return [214, 222, 250];
  if (y > 94 && y < 100 && x > 56 && x < 136) return [190, 196, 210];
  if (y > 106 && y < 118 && x > 72 && x < 120) return [36, 52, 120];
  return [255, 255, 255];
});

// ---- the documents ------------------------------------------------------------------------------
const text = (s: string) => new TextEncoder().encode(s);

const KITCHEN_QUOTE = `# Bellini Builds: kitchen renovation quote

Client: Maya Lindqvist, Williamsburg

| Item | Price |
| --- | --- |
| Demolition and disposal | $2,400 |
| Cabinets (shaker, painted, 14 units) | $9,800 |
| Quartz countertop, templated and installed | $4,600 |
| Backsplash tile, labour (tile chosen by the client) | $1,900 |
| Plumbing: sink, dishwasher, gas line check | $2,100 |

Total: $20,800. Six weeks of work once the cabinets arrive.

Marco Bellini, Bellini Builds
`;

const LISBON_ITINERARY = `# Lisbon itinerary (from Ines)

- Thursday: land 09:55 on TP 202, check in at Casa do Alfama, slow walk to the Miradouro de Santa Luzia.
- Friday: pastéis in Belém, the Jerónimos Monastery, sunset at the river.
- Saturday: dinner at Ines's place.
- Sunday: fado night in Alfama.
- Tuesday: day trip to Sintra (leave early, Pena Palace first).
- Wednesday: fly home on TP 201 at 13:30.

Bring walking shoes. Lisbon is all hills.
`;

const ATLAS_BRIEF = `# Atlas onboarding: design brief

Goal: a new team reaches its first project in under five minutes.

1. Merge the invite step into workspace setup (usability sessions: 4 of 6 participants stalled on invites).
2. Empty states that teach the first action instead of showing a blank table.
3. Primary button colour: Ink 600 (the lighter blue failed contrast).

Owners: Maya (design), Leo (prototype), June (research). Demo at month end.
`;

function media(
  key: string,
  filename: string,
  bytes: Uint8Array,
  project: ProjectKey,
  caption: string | null,
): SeedMedia {
  return {
    key,
    filename,
    mime: filename.endsWith('.png') ? 'image/png' : 'text/markdown',
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    caption,
    project,
  };
}

/** Every image and document in the devworld. */
export const MEDIA: readonly SeedMedia[] = [
  media(
    'zellige',
    'kitchen-tile-sample-zellige.png',
    zellige,
    'kitchen',
    'Kitchen backsplash tile sample from the showroom: glossy green zellige tiles with warm off-white grout, each handmade tile a slightly different shade. A photo for the kitchen renovation.',
  ),
  media(
    'subway',
    'kitchen-tile-sample-matte-subway.png',
    subway,
    'kitchen',
    'Kitchen backsplash tile sample from the showroom: matte white subway tiles in a running bond with light grey grout. A photo for the kitchen renovation.',
  ),
  media(
    'alfama',
    'lisbon-alfama-rooftops.png',
    alfama,
    'lisbon',
    'Lisbon trip: terracotta rooftops of Alfama at dusk, stepping down the hill toward the Tagus river near the Alfama hotel. A photo from Ines.',
  ),
  media(
    'tram',
    'lisbon-tram-28.png',
    tram,
    'lisbon',
    'Lisbon trip: the yellow number 28 tram on a cobbled street in Alfama, Lisbon. A photo from Ines.',
  ),
  media(
    'atlas-invite',
    'atlas-onboarding-invite-mockup.png',
    atlasInvite,
    'atlas',
    'Atlas onboarding flow mockup in Figma: the Atlas invite step with a dark header, the heading "Invite your team", two email fields and an Ink 600 primary button. A screenshot of the Atlas prototype.',
  ),
  media(
    'atlas-empty',
    'atlas-onboarding-empty-state-mockup.png',
    atlasEmpty,
    'atlas',
    'Atlas onboarding flow mockup in Figma: an Atlas empty state with an illustration circle, one line of copy and an Ink 600 button to create the first project. A screenshot of the Atlas prototype.',
  ),
  media('kitchen-quote', 'kitchen-renovation-quote-bellini-builds.md', text(KITCHEN_QUOTE), 'kitchen', null),
  media('lisbon-itinerary', 'lisbon-trip-itinerary.md', text(LISBON_ITINERARY), 'lisbon', null),
  media('atlas-brief', 'atlas-onboarding-design-brief.md', text(ATLAS_BRIEF), 'atlas', null),
];

export function mediaByKey(key: string): SeedMedia {
  const m = MEDIA.find((x) => x.key === key);
  if (!m) throw new Error(`devworld: no media "${key}"`);
  return m;
}
