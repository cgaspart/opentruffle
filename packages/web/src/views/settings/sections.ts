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
  /** One line under the title in the section list. */
  blurb: string;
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
    blurb: 'Passphrase, passkeys, recovery codes, devices, API keys',
    group: 'You',
    icon: UserCircle,
    component: load(() => import('./account/AccountSection'), 'AccountSection'),
  },
  {
    id: 'memory',
    title: 'Memory',
    blurb: 'Profile, memories, insights and the people and projects it knows',
    group: 'You',
    icon: Brain,
    component: load(() => import('./memory/MemorySection'), 'MemorySection'),
  },
  {
    id: 'instructions',
    title: 'Custom instructions',
    blurb: 'How you want it to work and talk',
    group: 'You',
    icon: NotePencil,
    component: load(() => import('./instructions/InstructionsSection'), 'InstructionsSection'),
  },
  {
    id: 'notifications',
    title: 'Notifications',
    blurb: 'Devices, quiet hours, Telegram and ntfy',
    group: 'You',
    icon: BellRinging,
    component: load(() => import('./notifications/NotificationsSection'), 'NotificationsSection'),
  },
  {
    id: 'apps',
    title: 'Apps',
    blurb: 'Connected accounts, the app catalog and MCP servers',
    group: 'Assistant',
    icon: PlugsConnected,
    component: load(() => import('./apps/AppsSection'), 'AppsSection'),
  },
  {
    id: 'permissions',
    title: 'Permissions',
    blurb: 'What it may do in each account without asking',
    group: 'Assistant',
    icon: ShieldCheck,
    component: load(() => import('./apps/PermissionsSection'), 'PermissionsSection'),
  },
  {
    id: 'schedules',
    title: 'Schedules',
    blurb: 'Scheduled tasks and automations',
    group: 'Assistant',
    icon: CalendarDots,
    component: load(() => import('./schedules/SchedulesSection'), 'SchedulesSection'),
  },
  {
    id: 'tools',
    title: 'Tools',
    blurb: 'Tools it wrote for itself and the skills it reads',
    group: 'Assistant',
    icon: Wrench,
    component: load(() => import('./tools/ToolsSection'), 'ToolsSection'),
  },
  {
    id: 'browser',
    title: 'Browser',
    blurb: 'Site sign-ins and which sites it may browse',
    group: 'Assistant',
    icon: Browser,
    component: load(() => import('./browser/BrowserSection'), 'BrowserSection'),
  },
  {
    id: 'dream',
    title: 'Dreaming',
    blurb: 'Nightly learning window, how deep it goes and saved versions',
    group: 'Assistant',
    icon: MoonStars,
    component: load(() => import('./dream/DreamSection'), 'DreamSection'),
  },
  {
    id: 'audio',
    title: 'Audio',
    blurb: 'Microphone, voice and spoken replies',
    group: 'Assistant',
    icon: SpeakerHigh,
    component: load(() => import('./audio/AudioSection'), 'AudioSection'),
  },
  {
    id: 'models',
    title: 'Models',
    blurb: 'Engine profile, status, speed and slots',
    group: 'Box',
    icon: Cpu,
    component: load(() => import('./models/ModelsSection'), 'ModelsSection'),
  },
  {
    id: 'remote',
    title: 'Remote access',
    blurb: 'Tailscale and the local network address',
    group: 'Box',
    icon: GlobeHemisphereWest,
    component: load(() => import('./remote/RemoteSection'), 'RemoteSection'),
  },
  {
    id: 'privacy',
    title: 'Privacy',
    blurb: 'Air-gap mode, cloud features and data export',
    group: 'Box',
    icon: LockKey,
    component: load(() => import('./privacy/PrivacySection'), 'PrivacySection'),
  },
  {
    id: 'ambient',
    title: 'Ambient light',
    blurb: 'LED state, themes and scheduled dimming',
    group: 'Box',
    icon: LightbulbFilament,
    component: load(() => import('./ambient/AmbientSection'), 'AmbientSection'),
  },
  {
    id: 'developers',
    title: 'Coding agents',
    blurb: 'Skills and MCP for Claude Code and Codex, and building apps',
    group: 'Box',
    icon: Code,
    component: load(() => import('./developers/DevelopersSection'), 'DevelopersSection'),
  },
  {
    id: 'system',
    title: 'System',
    blurb: 'Updates, backups, logs and factory reset',
    group: 'Box',
    icon: Desktop,
    component: load(() => import('./system/SystemSection'), 'SystemSection'),
  },
];

export const GROUPS = ['You', 'Assistant', 'Box'] as const;

export function findSection(id: string | undefined): SectionDef | undefined {
  return SECTIONS.find((s) => s.id === id);
}
