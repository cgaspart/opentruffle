import { ArrowLeft, CaretRight, MagnifyingGlass, SignOut, Sparkle, X } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useRouter } from '@tanstack/react-router';
import { Suspense, useEffect, useRef, useState } from 'react';
import { Button, buttonClass, IconButton } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { api } from '../../lib/api';
import { logout, useAssistantName, useSettings } from '../../lib/auth';
import { lastView } from '../../lib/last-view';
import { errorMessage, toast } from '../../lib/toast';
import { sk } from './data';
import { findSection, GROUPS, type SectionDef, searchSections } from './sections';
import { formatUptime } from './system/format';
import { Badge, Panel } from './ui';
import './settings.css';

/** Phones show either the section list or one section; wider screens show both side by side. */
function useWide(): boolean {
  const query = '(min-width: 860px)';
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(query).matches === true);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setWide(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return wide;
}

function SectionSearch({
  query,
  onChange,
  results,
}: {
  query: string;
  onChange: (value: string) => void;
  results: readonly SectionDef[];
}) {
  const navigate = useNavigate();
  const field = useRef<HTMLInputElement>(null);
  return (
    <div className="glass flex min-w-0 shrink-0 items-center gap-2 rounded-full pr-1 pl-3.5 focus-within:ring-2 focus-within:ring-accent">
      <MagnifyingGlass size={17} className="shrink-0 text-ink-3" aria-hidden="true" />
      <input
        ref={field}
        type="search"
        placeholder="Search settings"
        aria-label="Search settings"
        autoComplete="off"
        enterKeyHint="search"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            onChange('');
          } else if (e.key === 'Enter') {
            const match =
              results.length === 1
                ? results[0]
                : results.find((s) => s.title.toLowerCase() === query.trim().toLowerCase());
            e.currentTarget.blur();
            if (match) {
              onChange('');
              void navigate({ to: '/settings/$section', params: { section: match.id } });
            }
          }
        }}
        className="h-11 min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-ink-3 [&::-webkit-search-cancel-button]:hidden"
      />
      {query && (
        <IconButton
          label="Clear settings search"
          size="sm"
          onClick={() => {
            onChange('');
            field.current?.focus();
          }}
        >
          <X size={15} weight="bold" />
        </IconButton>
      )}
    </div>
  );
}

function SectionNav({
  sections,
  current,
  large,
  onPick,
}: {
  sections: readonly SectionDef[];
  current?: string;
  large?: boolean;
  onPick?: () => void;
}) {
  return (
    <nav aria-label="Settings sections">
      <p role="status" className={sections.length ? 'sr-only' : 'px-3 py-4 text-[14px] text-ink-2'}>
        {sections.length
          ? `${sections.length} ${sections.length === 1 ? 'section' : 'sections'}`
          : 'No settings found. Try a different search.'}
      </p>
      <div className={cx('grid items-start', large ? 'gap-5 min-[860px]:grid-cols-3' : 'gap-4')}>
        {GROUPS.map((g) => {
          const group = sections.filter((s) => s.group === g);
          if (!group.length) return null;
          return (
            <div key={g} className="min-w-0">
              <h2 className="mb-1.5 px-3 text-[12px] font-semibold tracking-[0.08em] text-ink-2 uppercase">{g}</h2>
              <ul
                className={cx(
                  'flex flex-col',
                  large ? 'ot-settings-links glass overflow-hidden rounded-[22px]' : 'gap-0.5',
                )}
              >
                {group.map((s) => (
                  <li key={s.id}>
                    <NavItem s={s} active={s.id === current} large={large} onPick={onPick} />
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </nav>
  );
}

function NavItem({
  s,
  active,
  large,
  onPick,
}: {
  s: SectionDef;
  active: boolean;
  large?: boolean;
  onPick?: () => void;
}) {
  const Icon = s.icon;
  return (
    <Link
      to="/settings/$section"
      params={{ section: s.id }}
      aria-current={active ? 'page' : undefined}
      onClick={onPick}
      className={cx(
        'flex items-center gap-3 text-ink transition-colors',
        large
          ? 'h-full px-4 py-3 hover:bg-glass-strong focus-visible:-outline-offset-2'
          : 'rounded-2xl px-3 py-1.5 hover:bg-accent-soft [@media(pointer:coarse)]:min-h-11',
        active && 'bg-glass-strong font-medium shadow-[0_1px_6px_-2px_rgb(0_0_0/0.12)]',
      )}
    >
      <Icon size={large ? 22 : 19} weight="duotone" className="shrink-0 text-accent" />
      <span className="min-w-0 flex-1">
        <span className={cx('block', large ? 'text-[15px] leading-snug font-medium' : 'text-[14.5px]')}>{s.title}</span>
        {large ? <span className="block text-[13px] leading-snug text-ink-2">{s.blurb}</span> : null}
      </span>
      {large ? <CaretRight size={16} className="ot-settings-caret shrink-0 text-ink-3" /> : null}
    </Link>
  );
}

/** Room under the content for the floating bottom bar, and for a notice stacked above it. */
const BAR_ROOM = 'pb-[calc(11rem+var(--bar-notice,0px))]';

function Frame({ children, flush }: { children: React.ReactNode; flush?: boolean }) {
  return (
    <main
      data-testid="settings"
      className={cx(
        'safe-x-page mx-auto w-full max-w-[1100px] pt-[max(1rem,calc(env(safe-area-inset-top)+0.5rem))] sm:pt-[max(2rem,calc(env(safe-area-inset-top)+0.5rem))] [@media(max-height:680px)]:pt-[max(1rem,calc(env(safe-area-inset-top)+0.5rem))]',
        !flush && BAR_ROOM,
      )}
    >
      {children}
    </main>
  );
}

/**
 * The section list beside a section on wide screens. It stays in view while the section scrolls
 * and ends above the floating bottom bar; on a short window the list scrolls by itself, with the
 * open section kept in view.
 */
function Sidebar({ current }: { current?: string }) {
  const [query, setQuery] = useState('');
  const sections = searchSections(query);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = list.current;
    if (box && query) {
      box.scrollTop = 0;
      return;
    }
    const active = current ? box?.querySelector<HTMLElement>('[aria-current="page"]') : null;
    if (!box || !active) return;
    const a = active.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (a.top < b.top) box.scrollTop -= b.top - a.top + 8;
    else if (a.bottom > b.bottom - 24) box.scrollTop += a.bottom - b.bottom + 32;
  }, [current, query]);
  return (
    <div
      data-testid="settings-sidebar"
      className="sticky top-[max(2rem,calc(env(safe-area-inset-top)+0.5rem))] flex max-h-[calc(var(--viewport-h)-env(safe-area-inset-top)-env(safe-area-inset-bottom)-var(--bar-notice,0px)-var(--keyboard-inset,0px)-9rem)] flex-col self-start [@media(max-height:680px)]:top-[max(1rem,calc(env(safe-area-inset-top)+0.5rem))] [@media(max-height:680px)]:max-h-[calc(var(--viewport-h)-env(safe-area-inset-top)-env(safe-area-inset-bottom)-var(--bar-notice,0px)-var(--keyboard-inset,0px)-8rem)]"
    >
      {/* The line box matches the section title's (36px), so both titles share a baseline. */}
      <div className="mb-3 flex shrink-0 items-center justify-between gap-2">
        <Link
          to="/settings"
          activeOptions={{ exact: true }}
          className="block px-3 font-serif text-[36px] leading-[1.08] text-ink"
        >
          <span className="text-[30px] tracking-[-0.02em]">Settings</span>
        </Link>
        <CloseButton />
      </div>
      <SectionSearch query={query} onChange={setQuery} results={sections} />
      <div
        ref={list}
        className="-mx-1 mt-3 min-h-0 overflow-y-auto overscroll-contain px-1 pb-5 [mask-image:linear-gradient(to_bottom,black_calc(100%-20px),transparent)]"
      >
        <SectionNav current={current} sections={sections} onPick={() => setQuery('')} />
      </div>
    </div>
  );
}

/** Leaves Settings for the view it was opened from. */
function CloseButton() {
  const router = useRouter();
  return (
    <IconButton label="Close settings" tone="glass" onClick={() => void router.navigate({ href: lastView() })}>
      <X size={18} weight="bold" />
    </IconButton>
  );
}

function SignOutButton() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="ghost"
      size="sm"
      icon={<SignOut size={15} />}
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await logout(qc);
          void navigate({ to: '/login', replace: true });
        } catch (e) {
          toast.error('Could not sign out', { body: errorMessage(e) });
          setBusy(false);
        }
      }}
    >
      Sign out
    </Button>
  );
}

function Overview() {
  const name = useAssistantName();
  const { data: settings } = useSettings();
  const status = useQuery({
    queryKey: sk.systemStatus,
    queryFn: ({ signal }) => api.call('GET /system/status', { signal }),
    refetchInterval: 15_000,
  });
  const s = status.data;
  return (
    <section className="glass mt-6 flex flex-col gap-3 rounded-[22px] px-4 py-4 min-[860px]:flex-row min-[860px]:items-center">
      <div className="min-w-0 min-[860px]:w-1/5 [overflow-wrap:anywhere]">
        <h2 className="text-[15px] font-semibold text-ink">{name} on this box</h2>
        {settings?.user_name && <p className="text-[13px] text-ink-2">Set up for {settings.user_name}</p>}
      </div>
      {s ? (
        <dl className="grid flex-1 grid-cols-2 gap-x-2 gap-y-3 text-[14px] min-[600px]:grid-cols-3 min-[860px]:grid-cols-6">
          <div>
            <dt className="text-ink-3">Version</dt>
            <dd className="font-medium text-ink">{s.version}</dd>
          </div>
          <div>
            <dt className="text-ink-3">Uptime</dt>
            <dd className="font-medium text-ink">{formatUptime(s.uptime_s)}</dd>
          </div>
          <div>
            <dt className="text-ink-3">Engine profile</dt>
            <dd className="font-medium text-ink capitalize">{s.profile}</dd>
          </div>
          <div>
            <dt className="text-ink-3">Remote access</dt>
            <dd>
              <Badge tone={s.remote.on ? 'go' : 'muted'}>{s.remote.on ? 'On' : 'Off'}</Badge>
            </dd>
          </div>
          <div>
            <dt className="text-ink-3">Air-gap</dt>
            <dd>
              <Badge tone={s.airgap ? 'accent' : 'muted'}>{s.airgap ? 'On' : 'Off'}</Badge>
            </dd>
          </div>
          <div>
            <dt className="text-ink-3">Dreaming</dt>
            <dd>
              <Badge tone={s.dream_mode === 'weights' ? 'go' : 'muted'}>
                {s.dream_mode === 'weights'
                  ? 'Learns nightly'
                  : s.dream_mode === 'insights_only'
                    ? 'Insights only'
                    : 'Off'}
              </Badge>
            </dd>
          </div>
        </dl>
      ) : status.isError ? (
        <p className="text-[14px] text-ink-3">The box did not report its status. {errorMessage(status.error)}</p>
      ) : (
        <div className="flex items-center gap-2 text-ink-3" role="status">
          <Spinner size={15} /> Checking the box…
        </div>
      )}
    </section>
  );
}

function SectionBody({ section }: { section: SectionDef }) {
  const C = section.component;
  return (
    <Suspense
      fallback={
        <div className="flex items-center gap-2 py-10 text-ink-3" role="status">
          <Spinner size={18} /> Loading {section.title.toLowerCase()}…
        </div>
      }
    >
      <C />
    </Suspense>
  );
}

/** Common tasks first. The box status follows the links so it never pushes them down on a phone. */
export function SettingsIndex() {
  const { data: settings } = useSettings();
  const [query, setQuery] = useState('');
  const sections = searchSections(query);
  useEffect(() => {
    document.title = 'Settings';
    window.scrollTo(0, 0);
  }, []);
  return (
    <Frame>
      <div className="mb-5 grid grid-cols-[1fr_auto] items-center gap-3 min-[600px]:grid-cols-[1fr_1.2fr_1fr] [@media(max-height:680px)]:mb-3">
        <h1 className="font-serif text-[38px] leading-none tracking-[-0.02em] text-ink">Settings</h1>
        <div className="flex items-center justify-end gap-2 min-[600px]:col-start-3">
          <SignOutButton />
          <CloseButton />
        </div>
        <div className="col-span-full min-w-0 min-[600px]:col-span-1 min-[600px]:col-start-2 min-[600px]:row-start-1">
          <SectionSearch query={query} onChange={setQuery} results={sections} />
        </div>
      </div>
      {settings && !settings.onboarding_complete ? (
        <Panel testId="finish-setup">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Sparkle size={22} weight="duotone" className="text-accent" />
              <p className="text-[15px] text-ink">Setup is not finished yet.</p>
            </div>
            <Link to="/onboarding" className={buttonClass('primary', 'sm')}>
              Continue setup
            </Link>
          </div>
        </Panel>
      ) : null}
      <SectionNav sections={sections} large />
      {!query.trim() && <Overview />}
    </Frame>
  );
}

/** `/settings/<section>`. */
export function SettingsSectionPage() {
  const { section: id } = useParams({ strict: false }) as { section?: string };
  const section = findSection(id);
  const wide = useWide();
  useEffect(() => {
    document.title = section ? `${section.title} · Settings` : 'Settings';
    // The router keeps the scroll offset of the page before: a section opens at its top.
    window.scrollTo(0, 0);
  }, [section]);
  const back = (
    <div className="header-scrim sticky top-0 z-10 -mx-4 -mt-[max(1rem,calc(env(safe-area-inset-top)+0.5rem))] -mb-1 flex items-center justify-between gap-3 px-4 pt-[max(1rem,calc(env(safe-area-inset-top)+0.5rem))] pb-4 sm:-mx-6 sm:px-6">
      <Link to="/settings" activeOptions={{ exact: true }} className={buttonClass('quiet', 'md', 'bg-glass-strong')}>
        <ArrowLeft size={15} /> Settings
      </Link>
      <CloseButton />
    </div>
  );
  const body = section ? (
    <SectionBody key={section.id} section={section} />
  ) : (
    <Panel title="No such settings page">
      <p className="text-[14.5px] text-ink-2">There is nothing at “{id}”. Pick a section from the list.</p>
    </Panel>
  );
  return (
    // Keep the body at the same place in the tree. Rotating a foldable across the sidebar
    // breakpoint must preserve unsaved edits, open dialogs and focus.
    <Frame flush>
      <div className={wide ? 'grid grid-cols-[220px_1fr] gap-5 lg:grid-cols-[250px_1fr] lg:gap-8' : undefined}>
        {wide ? <Sidebar current={section?.id} /> : back}
        <div className={cx('min-w-0', BAR_ROOM)}>{body}</div>
      </div>
    </Frame>
  );
}
