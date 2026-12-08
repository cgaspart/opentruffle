import { useMemo } from 'react';
import { encodeQr, QrTooLongError, qrSvgPath } from './qr';

/**
 * A QR code drawn as one SVG path. Always dark on white (with the quiet zone) so phone cameras
 * read it in dark mode too.
 */
export function QrCode({ value, size = 200, label }: { value: string; size?: number; label: string }) {
  const code = useMemo(() => {
    try {
      return encodeQr(value, { ecc: 'M' });
    } catch (e) {
      if (e instanceof QrTooLongError) return null;
      throw e;
    }
  }, [value]);
  if (!code) return null;
  const quiet = 4;
  const dim = code.size + quiet * 2;
  return (
    <svg
      role="img"
      aria-label={label}
      data-testid="qr-code"
      data-qr-value={value}
      width={size}
      height={size}
      viewBox={`0 0 ${dim} ${dim}`}
      shapeRendering="crispEdges"
      className="rounded-[14px]"
    >
      <rect width={dim} height={dim} fill="#fff" />
      <path d={qrSvgPath(code, quiet)} fill="#111" />
    </svg>
  );
}
