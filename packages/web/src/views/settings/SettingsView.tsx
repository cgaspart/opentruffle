import { ArrowLeft, CaretRight, SignOut, Sparkle } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { Suspense, useEffect, useState } from 'react';
import { Button, buttonClass } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { api } from '../../lib/api';
import { logout, useAssistantName, useSettings } from '../../lib/auth';
import { errorMessage, toast } from '../../lib/toast';
import { sk } from './data';
import { findSection, GROUPS, SECTIONS, type SectionDef } from './sections';
import { formatUptime } from './system/format';
import { Badge, Panel } from './ui';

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

function SectionNav({ current, large }: { current?: string; large?: boolean }) {
  return (
    <nav aria-label="Settings sections" className="flex flex-col gap-5">
      {GROUPS.map((g) => (
        <div key={g}>
          <h2 className="mb-1.5 px-3 text-[12px] font-semibold tracking-[0.08em] text-ink-3 uppercase">{g}</h2>
          <ul className={cx('flex flex-col', large ? 'glass gap-0 overflow-hidden rounded-[22px]' : 'gap-0.5')}>
            {SECTIONS.filter((s) => s.group === g).map((s) => (
              <li key={s.id} className={cx(large && '[&+&]:border-t [&+&]:border-line')}>
                <NavItem s={s} active={s.id === current} large={large} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function NavItem({ s, active, large }: { s: SectionDef; active: boolean; large?: boolean }) {
  const Icon = s.icon;
  return (
    <Link
      to="/settings/$section"
      params={{ section: s.id }}
      aria-current={active ? 'page' : undefined}
      className={cx(
        'flex items-center gap-3 text-ink transition-colors',
        large ? 'px-4 py-3 hover:bg-glass-strong' : 'rounded-2xl px-3 py-2 hover:bg-accent-soft',
        active && 'bg-glass-strong font-medium shadow-[0_1px_6px_-2px_rgb(0_0_0/0.12)]',
      )}
    >
      <Icon size={large ? 22 : 19} weight="duotone" className="shrink-0 text-accent" />
      <span className="min-w-0 flex-1">
        <span className={cx('block truncate', large ? 'text-[15.5px]' : 'text-[14.5px]')}>{s.title}</span>
        {large ? <span className="block truncate text-[12.5px] text-ink-3">{s.blurb}</span> : null}
      </span>
      {large ? <CaretRight size={16} className="shrink-0 text-ink-3" /> : null}
    </Link>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <main data-testid="settings" className="safe-top mx-auto w-full max-w-[1100px] px-4 pt-4 pb-44 sm:px-6 sm:pt-8">
      {children}
    </main>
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

/** A glance at the box beside the list on wide screens (and atop it on phones). */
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
    <div className="flex flex-col gap-4">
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
      <Panel
        title={`${name} on this box`}
        description={settings?.user_name ? `Set up for ${settings.user_name}` : undefined}
      >
        {s ? (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-[14px] sm:grid-cols-3">
            <div>
              <dt className="text-ink-3">Version</dt>
              <dd className="font-medium text-ink">{s.version}</dd>
            </div>
            <div>
              <dt className="text-ink-3">Up for</dt>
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
      </Panel>
    </div>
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

/** `/settings`: the list (and an overview on wide screens). */
export function SettingsIndex() {
  const wide = useWide();
  useEffect(() => {
    document.title = 'Settings';
  }, []);
  return (
    <Frame>
      <div className="mb-5 flex items-end justify-between gap-3">
        <h1 className="font-serif text-[38px] leading-none tracking-[-0.02em] text-ink">Settings</h1>
        <SignOutButton />
      </div>
      {wide ? (
        <div className="grid grid-cols-[250px_1fr] gap-8">
          <SectionNav />
          <Overview />
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          <Overview />
          <SectionNav large />
        </div>
      )}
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
  }, [section]);
  const back = (
    <Link to="/settings" className={buttonClass('ghost', 'sm', '-ml-2 mb-3')}>
      <ArrowLeft size={15} /> Settings
    </Link>
  );
  const body = section ? (
    <SectionBody key={section.id} section={section} />
  ) : (
    <Panel title="No such settings page">
      <p className="text-[14.5px] text-ink-2">There is nothing at “{id}”. Pick a section from the list.</p>
    </Panel>
  );
  return (
    <Frame>
      {wide ? (
        <div className="grid grid-cols-[250px_1fr] gap-8">
          <div>
            <Link
              to="/settings"
              className="mb-5 block px-3 font-serif text-[30px] leading-none tracking-[-0.02em] text-ink"
            >
              Settings
            </Link>
            <SectionNav current={section?.id} />
          </div>
          <div className="min-w-0">{body}</div>
        </div>
      ) : (
        <div className="min-w-0">
          {back}
          {body}
        </div>
      )}
    </Frame>
  );
}
