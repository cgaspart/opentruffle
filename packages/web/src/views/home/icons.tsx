import type { CardKind } from '@opentruffle/shared';
import {
  Airplane,
  Archive,
  Article,
  Bank,
  Bell,
  CalendarBlank,
  Car,
  ChartLineUp,
  ChatCircleText,
  CheckCircle,
  Clock,
  CloudSun,
  Coffee,
  CurrencyDollar,
  DiscordLogo,
  EnvelopeSimple,
  Eye,
  Folder,
  ForkKnife,
  Gift,
  GithubLogo,
  Globe,
  GoogleLogo,
  Heart,
  House,
  type Icon,
  Image as ImageIcon,
  ImagesSquare,
  Lightning,
  LinkSimple,
  MapPin,
  MusicNotes,
  Newspaper,
  NotionLogo,
  Package,
  Pause,
  Play,
  Receipt,
  ShieldCheck,
  ShoppingBag,
  ShoppingCart,
  SkipBack,
  SkipForward,
  SlackLogo,
  Sparkle,
  SpotifyLogo,
  SquaresFour,
  Star,
  Table,
  TelegramLogo,
  Truck,
  Wallet,
  Warning,
} from '@phosphor-icons/react';
import { cx } from '../../components/ui/cx';
import { appLabel, hueOf } from './format';

/**
 * Icons on cards. Card JSON names icons by Phosphor name (shared/cards.ts), but importing every
 * Phosphor icon would ship the whole set, so a curated map covers the names cards use; anything
 * else falls back to the card kind's icon.
 */

const NAMED: Record<string, Icon> = {
  airplane: Airplane,
  archive: Archive,
  article: Article,
  bank: Bank,
  bell: Bell,
  calendar: CalendarBlank,
  calendarblank: CalendarBlank,
  car: Car,
  chart: ChartLineUp,
  chartlineup: ChartLineUp,
  chat: ChatCircleText,
  chatcircletext: ChatCircleText,
  check: CheckCircle,
  checkcircle: CheckCircle,
  clock: Clock,
  cloudsun: CloudSun,
  weather: CloudSun,
  coffee: Coffee,
  currencydollar: CurrencyDollar,
  dollar: CurrencyDollar,
  envelope: EnvelopeSimple,
  envelopesimple: EnvelopeSimple,
  mail: EnvelopeSimple,
  eye: Eye,
  folder: Folder,
  forkknife: ForkKnife,
  food: ForkKnife,
  gift: Gift,
  globe: Globe,
  heart: Heart,
  house: House,
  image: ImageIcon,
  images: ImagesSquare,
  imagessquare: ImagesSquare,
  lightning: Lightning,
  link: LinkSimple,
  linksimple: LinkSimple,
  mappin: MapPin,
  music: MusicNotes,
  musicnotes: MusicNotes,
  newspaper: Newspaper,
  news: Newspaper,
  package: Package,
  pause: Pause,
  play: Play,
  receipt: Receipt,
  shieldcheck: ShieldCheck,
  shoppingbag: ShoppingBag,
  shoppingcart: ShoppingCart,
  cart: ShoppingCart,
  skipback: SkipBack,
  skipforward: SkipForward,
  sparkle: Sparkle,
  squaresfour: SquaresFour,
  star: Star,
  table: Table,
  truck: Truck,
  wallet: Wallet,
  warning: Warning,
};

/** A Phosphor icon by (case- and separator-insensitive) name, if the curated set has it. */
export function namedIcon(name: string | undefined | null): Icon | null {
  if (!name) return null;
  return NAMED[name.toLowerCase().replace(/[\s_-]+/g, '')] ?? null;
}

export const KIND_ICON: Record<CardKind, Icon> = {
  text: Sparkle,
  media: ImageIcon,
  player: MusicNotes,
  tracker: Truck,
  table: Table,
  event: CalendarBlank,
  tiles: SquaresFour,
  action: Lightning,
  approval: ShieldCheck,
  link: LinkSimple,
  moodboard: ImagesSquare,
};

const APP_ICON: Record<string, Icon> = {
  spotify: SpotifyLogo,
  slack: SlackLogo,
  notion: NotionLogo,
  telegram: TelegramLogo,
  discord: DiscordLogo,
  github: GithubLogo,
  google: GoogleLogo,
  gmail: EnvelopeSimple,
  imap: EnvelopeSimple,
  mail: EnvelopeSimple,
  gcal: CalendarBlank,
  calendar: CalendarBlank,
  caldav: CalendarBlank,
  homeassistant: House,
  files: Folder,
  web: Globe,
  browser: Globe,
  rss: Newspaper,
  news: Newspaper,
  alphavantage: ChartLineUp,
  arxiv: Article,
  archive: Archive,
  uber: Car,
  lyft: Car,
  ubereats: ForkKnife,
  doordash: ForkKnife,
  amazon: ShoppingCart,
  ebay: ShoppingBag,
  bank: Bank,
};

/** Small round badge naming where a card came from: the app's icon, or the kind's. */
export function AppBadge({ appId, kind, className }: { appId: string | null; kind: CardKind; className?: string }) {
  const key = appId?.toLowerCase().replace(/[\s_-]+/g, '') ?? '';
  const Glyph = (key && APP_ICON[key]) || KIND_ICON[kind];
  const hue = appId ? hueOf(appId) : null;
  return (
    <span
      aria-hidden="true"
      className={cx(
        'flex size-7 shrink-0 items-center justify-center rounded-full',
        hue === null && 'bg-accent-soft text-accent',
        className,
      )}
      style={
        hue === null
          ? undefined
          : {
              background: `color-mix(in oklab, hsl(${hue} 70% 60%) 18%, transparent)`,
              color: `color-mix(in oklab, hsl(${hue} 55% 42%) 85%, var(--ink))`,
            }
      }
      title={appId ? appLabel(appId) : undefined}
    >
      <Glyph size={15} weight="duotone" />
    </span>
  );
}
