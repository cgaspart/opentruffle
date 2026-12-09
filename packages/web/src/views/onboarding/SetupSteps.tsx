import type { CatalogEntry, DreamSettings, Settings } from '@opentruffle/shared';
import { Bell, CheckCircle, DeviceMobile, Export, Globe, PlusSquare } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { TextField } from '../../components/ui/Field';
import { Spinner } from '../../components/ui/Spinner';
import { api } from '../../lib/api';
import { useAuthStatus, useSettings } from '../../lib/auth';
import { isIOS, isStandalone } from '../../lib/platform';
import { enablePush, PushError, pushSupport } from '../../lib/push';
import { qk } from '../../lib/query';
import { errorMessage } from '../../lib/toast';
import { TimezoneSelect } from '../settings/account/TimezoneSelect';
import { AppGlyph } from '../settings/apps/AppsSection';
import { InstallFlow, useInstallStarter } from '../settings/apps/InstallFlow';
import { sk, useAirgap } from '../settings/data';
import { DreamWindowFields, dreamWindowError } from '../settings/dream/DreamWindowFields';
import { RemoteAccessBody, useRemoteStatus, useSetRemote } from '../settings/remote/RemoteSection';
import { AirgapNote, Badge, Row, Switch } from '../settings/ui';
import type { StepProps } from './AccountSteps';
import { detectTimezone, isValidTimezone } from './flow';
import { canPromptInstall, installPlatform, onInstallPromptChange, promptInstall, withTimeout } from './install-prompt';
import { SkipButton, StepFrame } from './StepFrame';

function useSaveSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<Settings>) => api.call('PUT /settings', { body: patch }),
    onSuccess: (s) => qc.setQueryData(qk.settings, s),
  });
}

// --- about you -------------------------------------------------------------------------------------

export function YouStep({ next, back }: StepProps) {
  const settings = useSettings();
  const save = useSaveSettings();
  const tzId = useId();
  const [userName, setUserName] = useState('');
  const [assistant, setAssistant] = useState('');
  const [tz, setTz] = useState(() => detectTimezone());
  const [seeded, setSeeded] = useState(false);
  useEffect(() => {
    const s = settings.data;
    if (!s || seeded) return;
    setUserName(s.user_name);
    setAssistant(s.assistant_name);
    // The box defaults to UTC; prefer this device's zone unless one was chosen already.
    if (s.timezone && s.timezone !== 'UTC') setTz(s.timezone);
    setSeeded(true);
  }, [settings.data, seeded]);
  const nameError = userName.trim() ? null : 'What should it call you?';
  const [touched, setTouched] = useState(false);
  return (
    <StepFrame
      step="you"
      title="Introductions"
      lede="Names help it sound like yours. You can change them later."
      onBack={back}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (nameError) return;
          save.mutate(
            {
              user_name: userName.trim(),
              assistant_name: assistant.trim() || 'opentruffle',
              timezone: isValidTimezone(tz) ? tz : 'UTC',
            },
            { onSuccess: next },
          );
        }}
      >
        <TextField
          label="Your name"
          value={userName}
          onChange={(e) => setUserName(e.target.value)}
          autoComplete="given-name"
          maxLength={100}
          error={touched ? nameError : null}
          data-autofocus
        />
        <TextField
          label="Your assistant’s name"
          value={assistant}
          onChange={(e) => setAssistant(e.target.value)}
          maxLength={60}
          placeholder="opentruffle"
          hint="What you will call it. It answers to this name."
        />
        <div className="flex flex-col gap-1.5">
          <label htmlFor={tzId} className="text-[13px] font-medium text-ink-2">
            Time zone
          </label>
          <TimezoneSelect id={tzId} value={tz} onChange={setTz} />
        </div>
        {save.isError ? (
          <p role="alert" className="text-[14px] text-stop">
            {errorMessage(save.error)}
          </p>
        ) : null}
        <Button type="submit" variant="primary" size="lg" loading={save.isPending}>
          Continue
        </Button>
      </form>
    </StepFrame>
  );
}

// --- apps --------------------------------------------------------------------------------------------

const FEATURED = ['google', 'gmail', 'calendar', 'slack', 'notion', 'telegram'];

/** Featured apps (Google, Slack, Notion, Telegram) first, then the rest; at most `limit`. */
export function featuredApps(list: readonly CatalogEntry[], limit = 8): CatalogEntry[] {
  const rank = (e: CatalogEntry) => {
    const hay = `${e.bundle_id} ${e.name}`.toLowerCase();
    const i = FEATURED.findIndex((f) => hay.includes(f));
    return i === -1 ? FEATURED.length : i;
  };
  return [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).slice(0, limit);
}

export function AppsStep({ next, back }: StepProps) {
  const airgap = useAirgap();
  const starter = useInstallStarter();
  const catalog = useQuery({
    queryKey: sk.catalog(''),
    queryFn: ({ signal }) => api.call('GET /apps/catalog', { signal }).then((r) => r.apps),
    enabled: !airgap,
  });
  const pending =
    starter.start.isPending && starter.start.variables?.type === 'install' ? starter.start.variables.source : null;
  const anyInstalled = catalog.data?.some((e) => e.installed) ?? false;
  return (
    <StepFrame
      step="apps"
      title="Connect your apps"
      lede="It learns from what you connect: mail, calendar, chat and notes. Each account starts read-only."
      onBack={back}
      footer={
        anyInstalled ? (
          <Button variant="primary" size="lg" onClick={next}>
            Continue
          </Button>
        ) : (
          <SkipButton onClick={next} />
        )
      }
    >
      {airgap ? (
        <AirgapNote>Connecting apps needs the internet, and air-gap is on. You can connect them later.</AirgapNote>
      ) : catalog.isPending ? (
        <p className="flex items-center gap-2 text-[14px] text-ink-3" role="status">
          <Spinner size={14} /> Loading apps…
        </p>
      ) : catalog.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-[14px] text-stop">
            {errorMessage(catalog.error)}
          </p>
          <Button size="sm" onClick={() => void catalog.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="onboarding-app-list">
          {featuredApps(catalog.data).map((e) => (
            <li key={e.bundle_id} className="glass flex items-center gap-3 rounded-[18px] px-3 py-2.5">
              <AppGlyph name={e.name} icon={e.icon_url} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[15px] font-medium text-ink">{e.name}</div>
                <div className="line-clamp-1 text-[12.5px] text-ink-3">{e.description}</div>
              </div>
              {e.installed ? (
                <Badge tone="go">
                  <CheckCircle size={13} weight="fill" /> Connected
                </Badge>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  loading={pending === e.bundle_id}
                  onClick={() =>
                    starter.start.mutate({ type: 'install', source: e.bundle_id, kind: 'catalog', title: e.name })
                  }
                  aria-label={`Connect ${e.name}`}
                >
                  Connect
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="text-[13px] text-ink-3">More apps, and any MCP server, under Settings → Apps.</p>
      <InstallFlow
        session={starter.session?.session ?? null}
        title={starter.session?.title}
        onClose={() => {
          starter.close();
          void catalog.refetch();
        }}
      />
    </StepFrame>
  );
}

// --- remote ------------------------------------------------------------------------------------------

export function RemoteStep({ next, back }: StepProps) {
  const airgap = useAirgap();
  const remote = useRemoteStatus();
  const set = useSetRemote();
  const r = remote.data;
  const ready = !airgap && !!r?.on && r.tailscale === 'running' && !!r.url;
  return (
    <StepFrame
      step="remote"
      title="Reach it from anywhere"
      lede="Tailscale links your phone and the box privately, without opening anything to the internet."
      onBack={back}
      footer={
        ready ? (
          <Button variant="primary" size="lg" onClick={next}>
            Continue
          </Button>
        ) : (
          <SkipButton onClick={next}>{r?.on ? 'Finish later' : 'Skip for now'}</SkipButton>
        )
      }
    >
      {airgap ? (
        <AirgapNote>Remote access is off while air-gap is on. The box answers only on your home network.</AirgapNote>
      ) : !r ? (
        remote.isError ? (
          <p role="alert" className="text-[14px] text-stop">
            {errorMessage(remote.error)}
          </p>
        ) : (
          <p className="flex items-center gap-2 text-[14px] text-ink-3" role="status">
            <Spinner size={14} /> Checking…
          </p>
        )
      ) : r.tailscale === 'not_installed' ? (
        <div className="flex flex-col items-start gap-3">
          <RemoteAccessBody r={r} />
          <Button variant="primary" icon={<Globe size={16} />} disabled>
            Turn on remote access
          </Button>
        </div>
      ) : r.on ? (
        <RemoteAccessBody r={r} />
      ) : (
        <div className="flex flex-col items-start gap-3">
          <p className="text-[15px] text-ink-2">
            You need a free Tailscale account. You can also turn this on later in Settings.
          </p>
          <Button
            variant="primary"
            icon={<Globe size={16} />}
            loading={set.isPending}
            onClick={() => set.mutate({ on: true })}
          >
            Turn on remote access
          </Button>
        </div>
      )}
    </StepFrame>
  );
}

// --- install to Home Screen --------------------------------------------------------------------

export function InstallStep({ next, back }: StepProps) {
  const [canPrompt, setCanPrompt] = useState(canPromptInstall);
  useEffect(() => onInstallPromptChange(() => setCanPrompt(canPromptInstall())), []);
  const standalone = isStandalone();
  const platform = installPlatform(typeof navigator === 'undefined' ? '' : navigator.userAgent, isIOS());
  return (
    <StepFrame
      step="install"
      title="Put it on your Home Screen"
      lede="It opens like an app, full screen, and can send notifications."
      onBack={back}
      footer={
        <Button variant="primary" size="lg" onClick={next}>
          {standalone ? 'Continue' : 'Done'}
        </Button>
      }
    >
      {standalone ? (
        <p className="flex items-center gap-2 text-[15px] text-ink" data-testid="already-installed">
          <CheckCircle size={20} weight="fill" className="text-go" /> Already installed on this device.
        </p>
      ) : canPrompt ? (
        <Button
          icon={<DeviceMobile size={16} />}
          className="self-start"
          onClick={() => void promptInstall().then((ok) => ok && next())}
        >
          Install app
        </Button>
      ) : platform === 'ios' ? (
        <ol
          className="glass flex flex-col gap-3 rounded-[20px] px-4 py-4 text-[15px] text-ink"
          data-testid="install-ios"
        >
          <li className="flex items-start gap-3">
            <Export size={20} className="mt-0.5 shrink-0 text-accent" />
            <span>
              In Safari, tap <strong>Share</strong>.
            </span>
          </li>
          <li className="flex items-start gap-3">
            <PlusSquare size={20} className="mt-0.5 shrink-0 text-accent" />
            <span>
              Choose <strong>Add to Home Screen</strong>, then <strong>Add</strong>.
            </span>
          </li>
          <li className="flex items-start gap-3">
            <DeviceMobile size={20} className="mt-0.5 shrink-0 text-accent" />
            <span>
              Open it from the Home Screen and sign in once more. Then, in <strong>Settings</strong>, tap{' '}
              <strong>Continue setup</strong> to turn on notifications there.
            </span>
          </li>
        </ol>
      ) : (
        <p className="text-[15px] text-ink-2" data-testid="install-other">
          {platform === 'android'
            ? 'Open the browser menu (⋮) and choose Install app or Add to Home screen.'
            : 'Use the install icon at the right of the address bar, or the browser menu’s Install option. Do the same on your phone.'}
        </p>
      )}
    </StepFrame>
  );
}

// --- notifications -------------------------------------------------------------------------------

export function NotificationsStep({ next, back }: StepProps) {
  const { data: auth } = useAuthStatus();
  const settings = useSettings();
  const save = useSaveSettings();
  const support = pushSupport(isStandalone(), isIOS());
  const [on, setOn] = useState(false);
  const enable = useMutation({
    // Must start from this tap: iOS grants permission only inside a user gesture.
    mutationFn: () => {
      if (!auth?.device_id) throw new PushError('This device is not signed in.');
      return withTimeout(
        enablePush(auth.device_id),
        15_000,
        'The app’s background worker is not ready. Reload the page and try again.',
      );
    },
    onSuccess: () => setOn(true),
  });
  const airgap = settings.data?.airgap ?? false;
  const updateCheck = (settings.data?.update_check ?? false) && !airgap;
  return (
    <StepFrame
      step="notifications"
      title="Stay in the loop"
      lede="Approvals, reminders and the morning briefing. Quiet hours keep nights calm."
      onBack={back}
      footer={
        on ? (
          <Button variant="primary" size="lg" onClick={next}>
            Continue
          </Button>
        ) : (
          <SkipButton onClick={next} />
        )
      }
    >
      {on ? (
        <p className="flex items-center gap-2 text-[15px] text-ink" data-testid="push-on">
          <CheckCircle size={20} weight="fill" className="text-go" /> Notifications are on for this device.
        </p>
      ) : support === 'supported' ? (
        <div className="flex flex-col items-start gap-2">
          <Button
            variant="primary"
            icon={<Bell size={16} />}
            loading={enable.isPending}
            onClick={() => enable.mutate()}
          >
            Turn on notifications
          </Button>
          {enable.isError ? (
            <p role="alert" className="text-[14px] text-stop">
              {errorMessage(enable.error)}
            </p>
          ) : null}
        </div>
      ) : support === 'needs_install' ? (
        <p className="text-[15px] text-ink-2">
          On iPhone and iPad, notifications work once the app is on your Home Screen. Open it from there and turn them
          on in Settings → Notifications.
        </p>
      ) : (
        <p className="text-[15px] text-ink-2">
          This browser cannot receive push notifications. Telegram and ntfy work too, under Settings.
        </p>
      )}
      <Row
        label="Tell me about updates"
        hint={
          airgap
            ? 'Off while air-gap is on.'
            : 'Once a day, ask GitHub whether a new version exists. Nothing else is sent.'
        }
      >
        <Switch
          checked={updateCheck}
          disabled={!settings.data || save.isPending || airgap}
          onChange={(update_check) => save.mutate({ update_check })}
          label="Tell me about updates"
        />
      </Row>
    </StepFrame>
  );
}

// --- dream ---------------------------------------------------------------------------------------

export function DreamStep({ next, back }: StepProps) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: sk.dreamSettings,
    queryFn: ({ signal }) => api.call('GET /dreams/settings', { signal }),
  });
  const [draft, setDraft] = useState<Pick<DreamSettings, 'window' | 'duration'> | null>(null);
  useEffect(() => {
    if (query.data && !draft) setDraft({ window: query.data.window, duration: query.data.duration });
  }, [query.data, draft]);
  const save = useMutation({
    mutationFn: (body: DreamSettings) => api.call('PUT /dreams/settings', { body }),
    onSuccess: (s) => {
      qc.setQueryData(sk.dreamSettings, s);
      void qc.invalidateQueries({ queryKey: qk.settings });
      void qc.invalidateQueries({ queryKey: qk.dreamOverview });
      next();
    },
  });
  const error = draft ? dreamWindowError(draft.window[0], draft.window[1]) : null;
  return (
    <StepFrame
      step="dream"
      title="When can it dream?"
      lede="While you sleep it reviews the day and trains what it learned into the model. Pick hours when you will not need it."
      onBack={back}
      footer={
        <Button
          variant="primary"
          size="lg"
          disabled={!draft || !!error}
          loading={save.isPending}
          onClick={() => query.data && draft && save.mutate({ ...query.data, ...draft, enabled: true })}
        >
          Continue
        </Button>
      }
    >
      {draft ? (
        <div className="glass rounded-[22px] px-4 py-4">
          <DreamWindowFields value={draft} onChange={setDraft} />
        </div>
      ) : query.isError ? (
        <p role="alert" className="text-[14px] text-stop">
          {errorMessage(query.error)}
        </p>
      ) : (
        <p className="flex items-center gap-2 text-[14px] text-ink-3" role="status">
          <Spinner size={14} /> Loading…
        </p>
      )}
      {save.isError ? (
        <p role="alert" className="text-[14px] text-stop">
          {errorMessage(save.error)}
        </p>
      ) : null}
    </StepFrame>
  );
}

// --- meet ----------------------------------------------------------------------------------------

export function MeetStep({
  back,
  onFinish,
  finishing,
  error,
}: {
  back?: (() => void) | null;
  onFinish: () => void;
  finishing: boolean;
  error: string | null;
}) {
  const settings = useSettings();
  const name = settings.data?.assistant_name?.trim() || 'opentruffle';
  const user = settings.data?.user_name?.trim();
  return (
    <StepFrame
      step="meet"
      title={user ? `All set, ${user}.` : 'All set.'}
      lede={`Let’s get to know each other. ${name} will ask a few questions in Main, and keeps learning from your apps in the background.`}
      onBack={finishing ? null : back}
      footer={
        <Button variant="primary" size="lg" loading={finishing} onClick={onFinish} data-autofocus>
          Say hello to {name}
        </Button>
      }
    >
      {error ? (
        <p role="alert" className="text-[14px] text-stop">
          {error}
        </p>
      ) : null}
    </StepFrame>
  );
}
