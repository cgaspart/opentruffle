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
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../lib/api';
import { useEvent } from '../../lib/events';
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

/** `GET /api/tools/icons`, refreshed when apps change. */
export function useToolIcons(): Record<string, string> | undefined {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['tools', 'icons'],
    queryFn: ({ signal }) => api.call('GET /tools/icons', { signal }).then((r) => r.icons),
    staleTime: 5 * 60_000,
    retry: false,
  });
  useEvent('app.installed', () => void qc.invalidateQueries({ queryKey: ['tools', 'icons'] }));
  useEvent('app.updated', () => void qc.invalidateQueries({ queryKey: ['tools', 'icons'] }));
  return q.data;
}

export function ToolIconGlyph({ spec, size = 14 }: { spec: ToolIconSpec | null; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (spec?.kind === 'image' && !broken) {
    return (
      <img
        src={spec.src}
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
