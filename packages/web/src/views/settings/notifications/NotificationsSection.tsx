import type { Device, Settings, Urgency } from '@opentruffle/shared';
import { Bell, BellSlash, MoonStars } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { api } from '../../../lib/api';
import { useAuthStatus, useSettings } from '../../../lib/auth';
import { isIOS, isStandalone } from '../../../lib/platform';
import { disablePush, enablePush, PushError, pushSupport } from '../../../lib/push';
import { errorMessage, toast } from '../../../lib/toast';
import { merge, sk, usePatchSettings } from '../data';
import { SecretField } from '../secrets';
import { Badge, Loaded, Panel, Row, SectionHeader, Select, Switch, TimeInput } from '../ui';
import { describeWindow, isQuietNow } from './quiet';

function ThisDevicePanel() {
  const qc = useQueryClient();
  const { data: auth } = useAuthStatus();
  const devices = useQuery({
    queryKey: sk.devices,
    queryFn: ({ signal }) => api.call('GET /devices', { signal }).then((r) => r.devices),
  });
  const me = devices.data?.find((d) => d.current || d.id === auth?.device_id);
  const support = pushSupport(isStandalone(), isIOS());
  const permission = typeof Notification !== 'undefined' ? Notification.permission : 'default';
  const enable = useMutation({
    mutationFn: () => {
      const id = auth?.device_id ?? me?.id;
      if (!id) throw new PushError('This device is not signed in.');
      return enablePush(id);
    },
    onSuccess: () => {
      toast.success('Notifications are on for this device');
      void qc.invalidateQueries({ queryKey: sk.devices });
    },
    onError: (e) => toast.error('Notifications not turned on', { body: errorMessage(e) }),
  });
  const disable = useMutation({
    mutationFn: async () => {
      await disablePush();
      if (me) await api.call('PATCH /devices/:id', { params: { id: me.id }, body: { notify: false } });
    },
    onSuccess: () => {
      toast.success('Notifications are off for this device');
      void qc.invalidateQueries({ queryKey: sk.devices });
    },
    onError: (e) => toast.error('Could not turn notifications off', { body: errorMessage(e) }),
  });
  const on = !!me?.has_push && me.notify;
  return (
    <Panel title="This device" testId="this-device-push">
      {support === 'needs_install' ? (
        <p className="text-[14.5px] text-ink-2">
          On iPhone and iPad, notifications work once the app is on your Home Screen: tap Share, then “Add to Home
          Screen”, and open it from there.
        </p>
      ) : support === 'unsupported' ? (
        <p className="text-[14.5px] text-ink-2">This browser cannot receive push notifications.</p>
      ) : (
        <Row
          label={on ? 'Notifications are on' : 'Notifications are off'}
          hint={
            permission === 'denied'
              ? 'The browser is blocking notifications for this site. Allow them in its site settings.'
              : 'Approvals, reminders and anything it thinks you should know.'
          }
        >
          {on ? (
            <Button icon={<BellSlash size={15} />} loading={disable.isPending} onClick={() => disable.mutate()}>
              Turn off
            </Button>
          ) : (
            <Button
              variant="primary"
              icon={<Bell size={15} />}
              loading={enable.isPending}
              disabled={permission === 'denied'}
              onClick={() => enable.mutate()}
            >
              Turn on
            </Button>
          )}
        </Row>
      )}
    </Panel>
  );
}

function DevicesNotifyPanel() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: sk.devices,
    queryFn: ({ signal }) => api.call('GET /devices', { signal }).then((r) => r.devices),
  });
  const toggle = useMutation({
    mutationFn: (v: { id: string; notify: boolean }) =>
      api.call('PATCH /devices/:id', { params: { id: v.id }, body: { notify: v.notify } }),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: sk.devices });
      const prev = qc.getQueryData<Device[]>(sk.devices);
      qc.setQueryData<Device[]>(sk.devices, (list) =>
        list?.map((d) => (d.id === v.id ? { ...d, notify: v.notify } : d)),
      );
      return { prev };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(sk.devices, ctx.prev);
      toast.error('Not changed', { body: errorMessage(e) });
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: sk.devices }),
  });
  return (
    <Panel title="Devices that notify" description="Push goes to every device switched on here.">
      <Loaded query={query}>
        {(devices) => {
          const withPush = devices.filter((d) => d.has_push);
          return withPush.length === 0 ? (
            <p className="text-[14px] text-ink-3">No device has notifications set up yet.</p>
          ) : (
            <div>
              {withPush.map((d) => (
                <Row key={d.id} label={d.name} hint={d.current ? 'This device' : undefined}>
                  <Switch
                    checked={d.notify}
                    label={`Notify ${d.name}`}
                    onChange={(notify) => toggle.mutate({ id: d.id, notify })}
                  />
                </Row>
              ))}
            </div>
          );
        }}
      </Loaded>
    </Panel>
  );
}

function QuietHoursPanel({ s }: { s: Settings }) {
  const patch = usePatchSettings();
  const q = s.quiet_hours;
  const set = (p: Partial<Settings['quiet_hours']>) => patch.mutate(merge(s, 'quiet_hours', p));
  const quiet = isQuietNow(q);
  const length = describeWindow(q.start, q.end);
  return (
    <Panel
      title="Quiet hours"
      description="Notifications wait until the morning. Urgent ones still come through."
      actions={quiet ? <Badge tone="accent">Quiet now</Badge> : null}
      testId="quiet-hours"
    >
      <Row label="Quiet hours" hint={q.enabled && length ? `${q.start}–${q.end} · ${length}` : undefined}>
        <Switch checked={q.enabled} label="Quiet hours" onChange={(enabled) => set({ enabled })} />
      </Row>
      <Row label="From and to">
        <TimeInput
          label="Quiet from"
          value={q.start}
          disabled={!q.enabled}
          onChange={(start) => start && set({ start })}
        />
        <span className="text-ink-3">to</span>
        <TimeInput label="Quiet until" value={q.end} disabled={!q.enabled} onChange={(end) => end && set({ end })} />
      </Row>
    </Panel>
  );
}

const URGENCY_OPTIONS: { value: Urgency; label: string }[] = [
  { value: 'low', label: 'Everything' },
  { value: 'normal', label: 'Normal and above' },
  { value: 'high', label: 'High and urgent' },
  { value: 'urgent', label: 'Urgent only' },
];

function ChannelsPanel({ s }: { s: Settings }) {
  const patch = usePatchSettings();
  const c = s.notify_channels;
  const [telegram, setTelegram] = useState(c.telegram_chat_id ?? '');
  const [ntfyUrl, setNtfyUrl] = useState(c.ntfy_url ?? '');
  const [ntfyTopic, setNtfyTopic] = useState(c.ntfy_topic ?? '');
  const minId = useId();
  useEffect(() => {
    setTelegram(c.telegram_chat_id ?? '');
    setNtfyUrl(c.ntfy_url ?? '');
    setNtfyTopic(c.ntfy_topic ?? '');
  }, [c.telegram_chat_id, c.ntfy_url, c.ntfy_topic]);
  const urlError =
    ntfyUrl.trim() && !/^https?:\/\/\S+$/.test(ntfyUrl.trim()) ? 'Use a full URL, like https://ntfy.sh' : null;
  const dirty =
    telegram.trim() !== (c.telegram_chat_id ?? '') ||
    ntfyUrl.trim() !== (c.ntfy_url ?? '') ||
    ntfyTopic.trim() !== (c.ntfy_topic ?? '');
  return (
    <Panel
      title="Other channels"
      description="Used when no device has push, or for messages at or above the level you pick."
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (urlError) return;
          patch.mutate(
            merge(s, 'notify_channels', {
              telegram_chat_id: telegram.trim() || null,
              ntfy_url: ntfyUrl.trim() || null,
              ntfy_topic: ntfyTopic.trim() || null,
            }),
            { onSuccess: () => toast.success('Channels saved') },
          );
        }}
      >
        <TextField
          label="Telegram chat id"
          value={telegram}
          onChange={(e) => setTelegram(e.target.value)}
          placeholder="123456789"
          hint="Needs a bot token (below) or the Telegram app connected. Send /start to your bot to find the id."
          inputMode="numeric"
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            label="ntfy server"
            value={ntfyUrl}
            onChange={(e) => setNtfyUrl(e.target.value)}
            placeholder="https://ntfy.sh"
            error={urlError}
          />
          <TextField label="ntfy topic" value={ntfyTopic} onChange={(e) => setNtfyTopic(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={minId} className="text-[13px] font-medium text-ink-2">
            Send to these channels
          </label>
          <Select
            id={minId}
            value={c.min_urgency_outside_push}
            options={URGENCY_OPTIONS}
            onChange={(e) =>
              patch.mutate(merge(s, 'notify_channels', { min_urgency_outside_push: e.target.value as Urgency }))
            }
            className="max-w-xs"
          />
        </div>
        <div>
          <Button type="submit" size="sm" variant="primary" disabled={!dirty || !!urlError} loading={patch.isPending}>
            Save channels
          </Button>
        </div>
      </form>
      <div className="mt-4 flex flex-col gap-3 border-t border-line pt-4" data-testid="channel-credentials">
        <p className="text-[13.5px] text-ink-3">
          Credentials, kept in the box’s vault. An open ntfy server needs none; one with access control takes a token,
          or a user name and password.
        </p>
        <SecretField
          vaultKey="notify.telegram.bot_token"
          label="Telegram bot token"
          what="Telegram"
          placeholder="123456:ABC-DEF…"
          hint="From @BotFather. Not needed when the Telegram app is connected."
          testId="secret-telegram-bot-token"
        />
        <SecretField
          vaultKey="notify.ntfy.token"
          label="ntfy access token"
          what="ntfy"
          placeholder="tk_…"
          hint="Used instead of a user name and password when both are stored."
          testId="secret-ntfy-token"
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <SecretField
            vaultKey="notify.ntfy.username"
            label="ntfy user name"
            what="ntfy"
            secret={false}
            testId="secret-ntfy-username"
          />
          <SecretField
            vaultKey="notify.ntfy.password"
            label="ntfy password"
            what="ntfy"
            testId="secret-ntfy-password"
          />
        </div>
      </div>
    </Panel>
  );
}

/** Settings → Notifications (§3.5, §5.3): this device, per-device toggles, quiet hours, channels. */
export function NotificationsSection() {
  const settings = useSettings();
  return (
    <div>
      <SectionHeader
        title="Notifications"
        description={
          <>
            Where and when it may reach you. <MoonStars size={15} className="inline align-[-2px]" /> Quiet hours hold
            everything but urgent messages.
          </>
        }
      />
      <ThisDevicePanel />
      <DevicesNotifyPanel />
      <Loaded query={settings}>
        {(s) => (
          <>
            <QuietHoursPanel s={s} />
            <ChannelsPanel s={s} />
          </>
        )}
      </Loaded>
    </div>
  );
}
