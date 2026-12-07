import { deflateSync, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { crc32, encodePng, ICON_FILES, renderIcon } from '../../src/lib/pwa-icons.ts';

const deflate = (d: Uint8Array) => new Uint8Array(deflateSync(d));

describe('PWA icon encoder', () => {
  it('computes the standard CRC-32', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('encodes a valid PNG with correct chunk CRCs and pixel data', () => {
    const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128]);
    const png = encodePng(2, 1, rgba, deflate);
    expect([...png.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    let off = 8;
    const chunks: string[] = [];
    let idat = new Uint8Array();
    while (off < png.length) {
      const len = view.getUint32(off);
      const type = new TextDecoder().decode(png.slice(off + 4, off + 8));
      chunks.push(type);
      expect(view.getUint32(off + 8 + len)).toBe(crc32(png, off + 4, off + 8 + len));
      if (type === 'IHDR') {
        expect(view.getUint32(off + 8)).toBe(2);
        expect(view.getUint32(off + 12)).toBe(1);
      }
      if (type === 'IDAT') idat = png.slice(off + 8, off + 8 + len);
      off += 12 + len;
    }
    expect(chunks).toEqual(['IHDR', 'IDAT', 'IEND']);
    // One filter byte (0) then the row.
    expect([...inflateSync(idat)]).toEqual([0, ...rgba]);
  });

  it('renders every manifest icon at its declared size', () => {
    for (const f of ICON_FILES) {
      const png = renderIcon(f, deflate);
      const view = new DataView(png.buffer, png.byteOffset);
      expect(view.getUint32(16)).toBe(f.size);
      expect(view.getUint32(20)).toBe(f.size);
    }
    expect(ICON_FILES.map((f) => f.fileName)).toContain('icons/apple-touch-icon.png');
  });
});
