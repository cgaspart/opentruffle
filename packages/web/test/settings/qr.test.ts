import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  dataCodewords,
  encodeQr,
  type QrEcc,
  QrTooLongError,
  qrSvgPath,
  rawDataModules,
} from '../../src/views/settings/remote/qr.ts';

/**
 * Reference matrices generated with the `qrcode` Python library (an independent encoder) by
 * `qr-fixtures.py`. Matching them bit for bit for the same mask proves the data encoding, Reed–
 * Solomon blocks, interleaving, placement, format and version information are right. (Libraries
 * disagree on the mask *choice* because their penalty heuristics differ; any mask is valid.)
 */
interface Fixture {
  text: string;
  ecc: QrEcc;
  version: number;
  mask: number;
  rows: string[];
}
const fixtures = JSON.parse(readFileSync(new URL('./qr-fixtures.json', import.meta.url), 'utf8')) as Fixture[];

const rows = (m: boolean[][]) => m.map((r) => r.map((c) => (c ? '1' : '0')).join(''));

describe('QR encoder', () => {
  it.each(fixtures.map((f) => [`${f.text.slice(0, 32)} (${f.ecc})`, f] as const))(
    'matches the reference encoder for %s',
    (_, f) => {
      const code = encodeQr(f.text, { ecc: f.ecc, mask: f.mask });
      expect(code.version).toBe(f.version);
      expect(code.size).toBe(f.rows.length);
      expect(rows(code.modules)).toEqual(f.rows);
    },
  );

  it('chooses a mask by penalty and draws it consistently', () => {
    for (const f of fixtures) {
      const auto = encodeQr(f.text, { ecc: f.ecc });
      expect(auto.mask).toBeGreaterThanOrEqual(0);
      expect(auto.mask).toBeLessThan(8);
      expect(auto.version).toBe(f.version);
      expect(rows(auto.modules)).toEqual(rows(encodeQr(f.text, { ecc: f.ecc, mask: auto.mask }).modules));
    }
  });

  it('a different mask changes the data area but not the finder patterns', () => {
    const f = fixtures[0]!;
    const other = (f.mask + 3) % 8;
    const code = encodeQr(f.text, { ecc: f.ecc, mask: other });
    expect(code.mask).toBe(other);
    const corner = (r: string[]) => r.slice(0, 7).map((x) => x.slice(0, 7));
    expect(corner(rows(code.modules))).toEqual(corner(f.rows));
    expect(rows(code.modules)).not.toEqual(f.rows);
  });

  it('knows the capacity tables', () => {
    // Version 1: 26 codewords, of which 19/16/13/9 are data at L/M/Q/H.
    expect(rawDataModules(1)).toBe(208);
    expect([dataCodewords(1, 'L'), dataCodewords(1, 'M'), dataCodewords(1, 'Q'), dataCodewords(1, 'H')]).toEqual([
      19, 16, 13, 9,
    ]);
    // Version 40-L holds 2956 data codewords.
    expect(dataCodewords(40, 'L')).toBe(2956);
  });

  it('grows the version with the payload and rejects what cannot fit', () => {
    expect(encodeQr('a', { ecc: 'L' }).version).toBe(1);
    expect(encodeQr('a'.repeat(100), { ecc: 'L' }).version).toBeGreaterThan(1);
    expect(() => encodeQr('a'.repeat(3000), { ecc: 'L' })).toThrow(QrTooLongError);
  });

  it('renders an SVG path offset by the quiet zone', () => {
    const code = encodeQr('hi', { ecc: 'L' });
    const path = qrSvgPath(code, 4);
    // The top-left finder corner module is dark and sits at (4, 4).
    expect(path.startsWith('M4 4h1v1h-1z')).toBe(true);
    const dark = code.modules.flat().filter(Boolean).length;
    expect(path.match(/M/g)?.length).toBe(dark);
  });
});
