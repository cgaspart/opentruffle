import type { LessonCategory, Palette } from '@opentruffle/shared';
import { hash32 } from './util.js';

/**
 * Orb palettes (§4.7.5 Summary, §1.4 L20). Each night's colours come from hashing its lesson
 * categories; they are mixed with the parent adapter's palette, so an orb starts grey and gains
 * colour as personalization accumulates.
 */

export const PALETTE_SIZE = 5;
/** The base model's orb. */
export const BASE_GREY = '#9a9a9f';

/** Hue family per category (degrees); the hash picks a shade inside the family. */
const CATEGORY_HUE: Record<LessonCategory, number> = {
  intent: 205,
  preference: 330,
  voice: 275,
  tool_use: 160,
  recovery: 28,
  grounding: 48,
};

/** How much of tonight's colour a promoted night adds to its parent's palette. */
export const MIX = 0.55;

function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + hue / 30) % 12;
    const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

const rgb = (hex: string): [number, number, number] => [
  Number.parseInt(hex.slice(1, 3), 16),
  Number.parseInt(hex.slice(3, 5), 16),
  Number.parseInt(hex.slice(5, 7), 16),
];

export function mixHex(a: string, b: string, t: number): string {
  const [ar, ag, ab] = rgb(a);
  const [br, bg, bb] = rgb(b);
  const ch = (x: number, y: number) =>
    Math.round(x + (y - x) * t)
      .toString(16)
      .padStart(2, '0');
  return `#${ch(ar, br)}${ch(ag, bg)}${ch(ab, bb)}`;
}

/** One colour per category present, ordered by how many lessons it had (ties by name). */
export function categoryColors(categories: readonly LessonCategory[], salt = ''): string[] {
  const counts = new Map<LessonCategory, number>();
  for (const c of categories) counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts.entries()]
    .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
    .map(([c]) => {
      const h = hash32(`${c}:${salt}`);
      const hue = CATEGORY_HUE[c] + ((h % 31) - 15);
      const sat = 0.55 + ((h >>> 8) % 30) / 100;
      const light = 0.5 + ((h >>> 16) % 16) / 100;
      return hslToHex(hue, sat, light);
    });
}

/**
 * Tonight's palette mixed into the parent's (grey for the base model). Colours cycle when there
 * are fewer than PALETTE_SIZE categories.
 */
export function derivePalette(
  categories: readonly LessonCategory[],
  parent: Palette | null | undefined,
  salt = '',
): Palette {
  const tonight = categoryColors(categories, salt);
  const base = parent?.length ? parent : [BASE_GREY];
  if (!tonight.length) return Array.from({ length: PALETTE_SIZE }, (_, i) => base[i % base.length] as string);
  return Array.from({ length: PALETTE_SIZE }, (_, i) =>
    mixHex(base[i % base.length] as string, tonight[i % tonight.length] as string, MIX),
  );
}
