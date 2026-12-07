/**
 * Build-time generation of the PWA icons (the orb mark on deep ink), so the installable manifest
 * ships real PNGs without binary assets in the repo. Pure TypeScript: the caller supplies zlib's
 * deflate (Node) so this module has no platform imports.
 */

export type Deflate = (data: Uint8Array) => Uint8Array;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/** Encode RGBA pixels (row-major, 4 bytes per pixel) as a PNG. */
export function encodePng(width: number, height: number, rgba: Uint8Array, deflate: Deflate): Uint8Array {
  if (rgba.length !== width * height * 4) throw new Error('pixel buffer size does not match dimensions');
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflate(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

type RGB = [number, number, number];
const INK: RGB = [34, 30, 51];
const PEACH: RGB = [255, 180, 140];
const ROSE: RGB = [240, 140, 180];
const VIOLET: RGB = [143, 125, 242];

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const mix = (a: RGB, b: RGB, t: number): RGB => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

export interface OrbIconOptions {
  size: number;
  /** Orb radius as a fraction of the icon size (maskable icons keep it inside the safe zone). */
  radius?: number;
  /** Paint the ink background (opaque) or leave it transparent. */
  background?: boolean;
  /** Monochrome white silhouette (Android notification badge). */
  monochrome?: boolean;
}

/** Render the orb mark to RGBA pixels. */
export function renderOrb(o: OrbIconOptions): Uint8Array {
  const { size } = o;
  const r = size * (o.radius ?? 0.34);
  const c = size / 2;
  const px = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - c) / r;
      const dy = (y + 0.5 - c) / r;
      const d = Math.hypot(dx, dy);
      const edge = clamp((1 - d) * r + 0.5); // 1 inside, antialiased rim
      const i = (y * size + x) * 4;
      if (o.monochrome) {
        px[i] = 255;
        px[i + 1] = 255;
        px[i + 2] = 255;
        px[i + 3] = Math.round(edge * 255);
        continue;
      }
      let bg: RGB = INK;
      let bgA = o.background === false ? 0 : 1;
      // halo around the orb
      const halo = Math.exp(-((Math.max(0, d - 1) * 2.2) ** 2)) * 0.55 * (d > 1 ? 1 : 0);
      bg = mix(bg, VIOLET, halo * 0.6);
      if (o.background === false) bgA = halo * 0.6;

      const t = clamp((dx - dy * 0.35) * 0.45 + 0.5);
      let col = t < 0.5 ? mix(PEACH, ROSE, t * 2) : mix(ROSE, VIOLET, (t - 0.5) * 2);
      col = mix(col, VIOLET, clamp((dy + 0.2) * 0.45));
      const shade = 1 - 0.32 * clamp((dx + dy) / Math.SQRT2);
      col = [col[0] * shade, col[1] * shade, col[2] * shade];
      const hl = Math.exp(-(((dx + 0.36) ** 2 + (dy + 0.42) ** 2) / 0.05)) * 0.9;
      col = mix(col, [255, 255, 255], hl);
      const rim = clamp((d - 0.82) / 0.18) * 0.35;
      col = mix(col, VIOLET, rim);

      // "over" compositing of the orb onto the (possibly transparent) background
      const a = edge + bgA * (1 - edge);
      const w = a === 0 ? 0 : edge / a;
      const out = mix(bg, col, w);
      px[i] = Math.round(clamp(out[0]!, 0, 255));
      px[i + 1] = Math.round(clamp(out[1]!, 0, 255));
      px[i + 2] = Math.round(clamp(out[2]!, 0, 255));
      px[i + 3] = Math.round(a * 255);
    }
  }
  return px;
}

export interface IconFile {
  fileName: string;
  size: number;
  purpose: 'any' | 'maskable' | 'monochrome' | 'apple';
}

export const ICON_FILES: readonly IconFile[] = [
  { fileName: 'icons/icon-192.png', size: 192, purpose: 'any' },
  { fileName: 'icons/icon-512.png', size: 512, purpose: 'any' },
  { fileName: 'icons/icon-maskable-512.png', size: 512, purpose: 'maskable' },
  { fileName: 'icons/apple-touch-icon.png', size: 180, purpose: 'apple' },
  { fileName: 'icons/badge-96.png', size: 96, purpose: 'monochrome' },
];

export function renderIcon(f: IconFile, deflate: Deflate): Uint8Array {
  const pixels =
    f.purpose === 'monochrome'
      ? renderOrb({ size: f.size, radius: 0.42, monochrome: true })
      : renderOrb({ size: f.size, radius: f.purpose === 'maskable' ? 0.28 : 0.34, background: true });
  return encodePng(f.size, f.size, pixels, deflate);
}

/** Inline SVG favicon (same mark). */
export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><radialGradient id="h" cx="34%" cy="30%" r="30%"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffb48c"/><stop offset=".5" stop-color="#f08cb4"/><stop offset="1" stop-color="#8f7df2"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="#221e33"/><circle cx="32" cy="32" r="20" fill="url(#g)"/><circle cx="32" cy="32" r="20" fill="url(#h)"/></svg>`;
