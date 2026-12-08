import type { CardKind } from '@opentruffle/shared';
import type { ComponentType } from 'react';
import { ActionCard } from './ActionCard';
import { ApprovalCard } from './ApprovalCard';
import { EventCard } from './EventCard';
import { LinkCard } from './LinkCard';
import { MediaCard } from './MediaCard';
import { MoodboardCard } from './MoodboardCard';
import { PlayerCard } from './PlayerCard';
import { TableCard } from './TableCard';
import { TextCard } from './TextCard';
import { TilesCard } from './TilesCard';
import { TrackerCard } from './TrackerCard';
import type { CardRendererProps } from './types';

/** One renderer per card kind in shared/cards.ts (the `satisfies` fails the build if one is missing). */
export const CARD_RENDERERS = {
  text: TextCard,
  media: MediaCard,
  player: PlayerCard,
  tracker: TrackerCard,
  table: TableCard,
  event: EventCard,
  tiles: TilesCard,
  action: ActionCard,
  approval: ApprovalCard,
  link: LinkCard,
  moodboard: MoodboardCard,
} as const satisfies { [K in CardKind]: ComponentType<CardRendererProps<K>> };

export type { CardRendererProps };
