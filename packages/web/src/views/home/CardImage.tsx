import { Eye, ImageBroken } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { cx } from '../../components/ui/cx';
import { hueOf } from './format';
import { useImageConsent } from './hooks';
import { classifyImage } from './links';

/**
 * An image on a card. The box's own attachments load at once; an outside image waits behind a
 * soft placeholder until the person taps "Show" (links.ts explains why). Broken images collapse
 * to the placeholder rather than the browser's broken-image glyph.
 */
export function CardImage({
  src,
  alt,
  className,
  imgClassName,
  seed,
  compact = false,
}: {
  src: string | undefined | null;
  alt: string;
  className?: string;
  imgClassName?: string;
  /** Tints the placeholder (defaults to the URL). */
  seed?: string;
  /** Too small for words: the "Show" button is just an eye. */
  compact?: boolean;
}) {
  const source = classifyImage(src);
  const allowed = useImageConsent((s) => (source.kind === 'remote' ? s.hosts.includes(source.host) : true));
  const allow = useImageConsent((s) => s.allow);
  const [broken, setBroken] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry loading when the image source changes
  useEffect(() => setBroken(false), [src]);
  const hue = hueOf(seed ?? src ?? alt);
  const placeholder = {
    background: `radial-gradient(120% 90% at 20% 10%, hsl(${hue} 80% 78% / 0.55), transparent 60%), radial-gradient(90% 80% at 90% 100%, hsl(${(hue + 60) % 360} 70% 70% / 0.45), transparent 70%), var(--accent-soft)`,
  };

  if (source.kind === 'none' || broken) {
    return (
      <div
        className={cx('flex items-center justify-center text-ink-3', className)}
        style={placeholder}
        role="img"
        aria-label={alt || 'Image unavailable'}
      >
        {broken ? <ImageBroken size={22} /> : null}
      </div>
    );
  }
  if (source.kind === 'remote' && !allowed) {
    return (
      <div className={cx('relative flex items-center justify-center', className)} style={placeholder}>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            allow(source.host);
          }}
          className={cx(
            'glass-strong inline-flex items-center rounded-full font-medium text-ink-2 transition-colors hover:text-ink',
            compact ? 'size-9 justify-center' : 'max-w-[90%] gap-1.5 px-3 py-1.5 text-[12.5px]',
          )}
          aria-label={`Show image from ${source.host}`}
          title={`Images from ${source.host} are not loaded until you ask`}
          data-testid="show-image"
        >
          <Eye size={compact ? 16 : 14} />
          {compact ? null : <span className="truncate">Show image from {source.host}</span>}
        </button>
      </div>
    );
  }
  return (
    <div className={cx('overflow-hidden', className)} style={placeholder}>
      <img
        src={source.src}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        className={cx('size-full object-cover', imgClassName)}
      />
    </div>
  );
}
