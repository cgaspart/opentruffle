import {
  BellRinging,
  Brain,
  Browser,
  CalendarDots,
  Code,
  Cpu,
  Desktop,
  GlobeHemisphereWest,
  type Icon,
  LightbulbFilament,
  LockKey,
  MoonStars,
  NotePencil,
  PlugsConnected,
  ShieldCheck,
  SpeakerHigh,
  UserCircle,
  Wrench,
} from '@phosphor-icons/react';
import { type ComponentType, type LazyExoticComponent, lazy } from 'react';

/** Settings sections (§5.3), in sidebar order. */
export interface SectionDef {
  id: string;
  title: string;
  blurb: string;
  /** Other control names and common terms that don't fit in the summary. */
  keywords?: string;
  group: 'You' | 'Assistant' | 'Box';
  icon: Icon;
  component: LazyExoticComponent<ComponentType>;
}

const load = <K extends string>(loader: () => Promise<Record<K, ComponentType>>, name: K) =>
  lazy(() => loader().then((m) => ({ default: m[name] })));

export const SECTIONS: readonly SectionDef[] = [
  {
    id: 'account',
    title: 'Account',
    blurb: 'Names, time zone and sign-in',
    keywords: 'timezone passphrase password passkeys recovery codes devices API keys sessions',
    group: 'You',
    icon: UserCircle,
    component: load(() => import('./account/AccountSection'), 'AccountSection'),
  },
  {
    id: 'memory',
    title: 'Memory',
    blurb: 'Memories, insights and profiles',
    keywords: 'people projects entities places history tags',
    group: 'You',
    icon: Brain,
    component: load(() => import('./memory/MemorySection'), 'MemorySection'),
  },
  {
    id: 'instructions',
    title: 'Custom instructions',
    blurb: 'How your assistant responds',
    keywords: 'style tone preferences',
    group: 'You',
    icon: NotePencil,
    component: load(() => import('./instructions/InstructionsSection'), 'InstructionsSection'),
  },
  {
    id: 'notifications',
    title: 'Notifications',
    blurb: 'Push notifications and quiet hours',
    keywords: 'devices alerts channels Telegram ntfy',
    group: 'You',
    icon: BellRinging,
    component: load(() => import('./notifications/NotificationsSection'), 'NotificationsSection'),
  },
  {
    id: 'apps',
    title: 'Apps',
    blurb: 'App catalog and connected accounts',
    keywords: 'install MCP servers connections',
    group: 'Assistant',
    icon: PlugsConnected,
    component: load(() => import('./apps/AppsSection'), 'AppsSection'),
  },
  {
    id: 'permissions',
    title: 'Permissions',
    blurb: 'Account access, payments and server tasks',
    keywords: 'approvals read write auto review server tasks sub-agents models tailscale folders emergency stop',
    group: 'Assistant',
    icon: ShieldCheck,
    component: load(() => import('./apps/PermissionsSection'), 'PermissionsSection'),
  },
  {
    id: 'schedules',
    title: 'Schedules',
    blurb: 'Automations and morning briefing',
    keywords: 'scheduled tasks RSS feeds',
    group: 'Assistant',
    icon: CalendarDots,
    component: load(() => import('./schedules/SchedulesSection'), 'SchedulesSection'),
  },
  {
    id: 'tools',
    title: 'Tools',
    blurb: 'Custom tools and skills',
    group: 'Assistant',
    icon: Wrench,
    component: load(() => import('./tools/ToolsSection'), 'ToolsSection'),
  },
  {
    id: 'browser',
    title: 'Browser',
    blurb: 'Site sign-ins and browsing access',
    keywords: 'profiles',
    group: 'Assistant',
    icon: Browser,
    component: load(() => import('./browser/BrowserSection'), 'BrowserSection'),
  },
  {
    id: 'dream',
    title: 'Dreaming',
    blurb: 'Nightly learning and saved versions',
    keywords: 'training window duration depth adapters lessons',
    group: 'Assistant',
    icon: MoonStars,
    component: load(() => import('./dream/DreamSection'), 'DreamSection'),
  },
  {
    id: 'audio',
    title: 'Audio',
    blurb: 'Microphone and spoken replies',
    keywords: 'voice dictation speech sound read aloud',
    group: 'Assistant',
    icon: SpeakerHigh,
    component: load(() => import('./audio/AudioSection'), 'AudioSection'),
  },
  {
    id: 'models',
    title: 'Models',
    blurb: 'Engine profile and thinking depth',
    keywords: 'reasoning speed slots status graphics memory',
    group: 'Box',
    icon: Cpu,
    component: load(() => import('./models/ModelsSection'), 'ModelsSection'),
  },
  {
    id: 'remote',
    title: 'Remote access',
    blurb: 'Tailscale and local network access',
    keywords: 'address LAN certificate login server Headscale',
    group: 'Box',
    icon: GlobeHemisphereWest,
    component: load(() => import('./remote/RemoteSection'), 'RemoteSection'),
  },
  {
    id: 'privacy',
    title: 'Privacy',
    blurb: 'Air-gap, web search and data export',
    keywords: 'airgap mode offline internet cloud frontier models',
    group: 'Box',
    icon: LockKey,
    component: load(() => import('./privacy/PrivacySection'), 'PrivacySection'),
  },
  {
    id: 'ambient',
    title: 'Ambient light',
    blurb: 'LED themes and scheduled dimming',
    keywords: 'WLED Home Assistant',
    group: 'Box',
    icon: LightbulbFilament,
    component: load(() => import('./ambient/AmbientSection'), 'AmbientSection'),
  },
  {
    id: 'developers',
    title: 'Coding agents',
    blurb: 'Claude Code, Codex and MCP',
    keywords: 'developer skills build apps',
    group: 'Box',
    icon: Code,
    component: load(() => import('./developers/DevelopersSection'), 'DevelopersSection'),
  },
  {
    id: 'system',
    title: 'System',
    blurb: 'Updates, storage, backups and logs',
    keywords: 'version factory reset erase disk long-context jobs latency',
    group: 'Box',
    icon: Desktop,
    component: load(() => import('./system/SystemSection'), 'SystemSection'),
  },
];

export const GROUPS = ['You', 'Assistant', 'Box'] as const;

export function findSection(id: string | undefined): SectionDef | undefined {
  return SECTIONS.find((s) => s.id === id);
}

/** Search locally without fetching any section data or loading the lazy routes. */
export function searchSections(query: string): readonly SectionDef[] {
  const terms = query
    .toLowerCase()
    .split(/[\s-]+/)
    .filter(Boolean);
  if (!terms.length) return SECTIONS;
  return SECTIONS.filter((section) => {
    const text = `${section.title} ${section.blurb} ${section.keywords ?? ''}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}
