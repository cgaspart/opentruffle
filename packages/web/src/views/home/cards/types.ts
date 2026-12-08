import type { Card, CardDataByKind, CardKind } from '@opentruffle/shared';
import type { ActionRunner } from '../CardActions';

/** Props every per-kind renderer receives (§5.3 `cards/*Card.tsx`). */
export interface CardRendererProps<K extends CardKind> {
  card: Card;
  /** `card.data`, validated against the kind's schema. */
  data: CardDataByKind[K];
  runner: ActionRunner;
  /** The card is lifted out of the canvas (more rows, larger media). */
  focused: boolean;
  /** IANA zone to show times and days in (the user's setting); the browser's zone when absent. */
  timeZone?: string | undefined;
}
