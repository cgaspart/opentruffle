import {
  Archive,
  Article,
  Bank,
  Bell,
  BookOpen,
  Brain,
  Browser,
  CalendarBlank,
  CalendarDots,
  Camera,
  Cards,
  ChartLineUp,
  ChatCircleText,
  ClockCounterClockwise,
  Code,
  CurrencyDollar,
  DiscordLogo,
  Envelope,
  EnvelopeSimple,
  FileText,
  Folder,
  FolderOpen,
  GithubLogo,
  Globe,
  GoogleLogo,
  Graph,
  HouseLine,
  type Icon,
  Lightbulb,
  MagnifyingGlass,
  MapPin,
  MusicNotes,
  Notebook,
  NotionLogo,
  PlugsConnected,
  ShoppingBag,
  ShoppingCart,
  SlackLogo,
  Sparkle,
  SpotifyLogo,
  TelegramLogo,
  UserCircle,
  Wrench,
} from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { qk } from '../../lib/query';
import { useAirgap } from '../settings/data';
import { type ToolIconSpec, toolIconFor } from './tool-icons';

/**
 * Tool icons (A10). Importing every Phosphor icon would ship the whole set, so a curated map
 * covers the built-in tools and the names apps use (manifest `phosphor_icon`); anything else shows
 * the generic wrench.
 */
const PHOSPHOR: Record<string, Icon> = {
  Archive,
  Article,
  Bank,
  Bell,
  BookOpen,
  Brain,
  Browser,
  Calendar: CalendarBlank,
  CalendarBlank,
  CalendarDots,
  Camera,
  Cards,
  ChartLineUp,
  ChatCircleText,
  ClockCounterClockwise,
  Code,
  CurrencyDollar,
  DiscordLogo,
  Envelope,
  EnvelopeSimple,
  FileText,
  Folder,
  FolderOpen,
  GithubLogo,
  Globe,
  GoogleLogo,
  Graph,
  HouseLine,
  Lightbulb,
  MagnifyingGlass,
  MapPin,
  MusicNotes,
  Notebook,
  NotionLogo,
  PlugsConnected,
  ShoppingBag,
  ShoppingCart,
  SlackLogo,
  Sparkle,
  SpotifyLogo,
  TelegramLogo,
  UserCircle,
  Wrench,
};

/** The curated Phosphor component for a name, if any. */
export function phosphorByName(name: string): Icon | null {
  return PHOSPHOR[name] ?? null;
}

/** `GET /api/tools/icons`, refreshed globally by lib/events.ts when apps change. */
export function useToolIcons(): Record<string, string> | undefined {
  const q = useQuery({
    queryKey: qk.toolIcons,
    queryFn: ({ signal }) => api.call('GET /tools/icons', { signal }).then((r) => r.icons),
    staleTime: 5 * 60_000,
    retry: false,
  });
  return q.data;
}

export function ToolIconGlyph({ spec, size = 14 }: { spec: ToolIconSpec | null; size?: number }) {
  const airgap = useAirgap();
  const src = spec?.kind === 'image' ? spec.src : null;
  const [broken, setBroken] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry loading whenever the icon URL changes
  useEffect(() => setBroken(false), [src]);
  const showImage = src !== null && !broken && !(airgap && /^https:\/\//i.test(src));
  if (showImage) {
    return (
      <img
        src={src}
        alt=""
        width={size}
        height={size}
        className="shrink-0 rounded-[3px] object-contain"
        referrerPolicy="no-referrer"
        loading="lazy"
        onError={() => setBroken(true)}
        data-testid="tool-icon"
      />
    );
  }
  const Glyph = (spec?.kind === 'phosphor' && phosphorByName(spec.name)) || Wrench;
  return (
    <Glyph
      size={size}
      weight="duotone"
      className="shrink-0"
      data-testid="tool-icon"
      data-icon={spec?.kind === 'phosphor' && phosphorByName(spec.name) ? spec.name : 'Wrench'}
    />
  );
}

/** The icon of one tool call. */
export function ToolIcon({
  name,
  args,
  icons,
  size,
}: {
  name: string;
  args?: unknown;
  icons: Record<string, string> | undefined;
  size?: number;
}) {
  return <ToolIconGlyph spec={toolIconFor(name, args, icons)} {...(size ? { size } : {})} />;
}
