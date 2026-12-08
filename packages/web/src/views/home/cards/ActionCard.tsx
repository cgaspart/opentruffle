import { CardImage } from '../CardImage';
import type { CardRendererProps } from './types';

/**
 * A one-tap suggestion ("Order it", H3): what it is, a picture and a price. The button itself is
 * the card's primary action, rendered full width by the card shell.
 */
export function ActionCard({ card, data }: CardRendererProps<'action'>) {
  if (!data.prompt && !data.image_url && !data.price) return null;
  return (
    <div data-testid="action-card" className="flex flex-col gap-3">
      {data.image_url ? (
        <div className="relative">
          <CardImage src={data.image_url} alt={card.title} seed={card.id} className="aspect-[16/10] rounded-[18px]" />
          {data.price ? (
            <span className="glass-strong absolute right-2.5 bottom-2.5 rounded-full px-3 py-1 text-[14px] font-semibold tabular-nums text-ink">
              {data.price}
            </span>
          ) : null}
        </div>
      ) : null}
      {data.prompt || (data.price && !data.image_url) ? (
        <div className="flex items-baseline justify-between gap-3">
          {data.prompt ? <p className="font-serif text-[17px] leading-snug text-ink">{data.prompt}</p> : <span />}
          {data.price && !data.image_url ? (
            <span className="shrink-0 text-[17px] font-semibold tabular-nums text-ink">{data.price}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
