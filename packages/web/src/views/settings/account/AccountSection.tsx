import type { ApiKeyCreated, ApiKeyScope, Device, Passkey } from '@opentruffle/shared';
import { Fingerprint, Key, PencilSimple, Plus, Trash } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { isReauthRequired, type ReauthContinueStep, ReauthDialog } from '../../../components/ReauthDialog';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { api } from '../../../lib/api';
import { clearLocalSession, useAuthStatus, useSettings } from '../../../lib/auth';
import { formatRelative } from '../../../lib/time';
import { errorMessage, toast } from '../../../lib/toast';
import { localhostPasskeyUrl, passkeyUnavailableReason } from '../../../lib/webauthn';
import { MIN_PASSPHRASE, passphraseError } from '../../onboarding/flow';
import { sk, usePatchSettings } from '../data';
import {
  Badge,
  ConfirmDialog,
  CopyField,
  EmptyState,
  inputClass,
  Loaded,
  Panel,
  SCROLL_DIALOG,
  SectionHeader,
  useDialogState,
} from '../ui';
import {
  completePasskeyRegistration,
  fetchPasskeyRegistrationOptions,
  PasskeySetupError,
  registerPasskey,
} from './passkey';
import { changePassphrase, isWrongPassphrase } from './passphrase';
import { RecoveryCodeList } from './RecoveryCodes';
import { TimezoneSelect } from './TimezoneSelect';

function YouPanel() {
  const { data: s } = useSettings();
  const patch = usePatchSettings();
  const [user, setUser] = useState('');
  const [assistant, setAssistant] = useState('');
  const [tz, setTz] = useState('UTC');
  const tzId = useId();
  const synced = useRef<{ user_name: string; assistant_name: string; timezone: string } | null>(null);
  useEffect(() => {
    if (!s) return;
    const prev = synced.current;
    // Only seed from server snapshots before the user starts editing or when the form is clean.
    if (!prev || (user === prev.user_name && assistant === prev.assistant_name && tz === prev.timezone)) {
      setUser(s.user_name);
      setAssistant(s.assistant_name);
      setTz(s.timezone);
      synced.current = { user_name: s.user_name, assistant_name: s.assistant_name, timezone: s.timezone };
    }
  }, [s, user, assistant, tz]);
  if (!s) return null;
  const dirty = user !== s.user_name || assistant !== s.assistant_name || tz !== s.timezone;
  return (
    <Panel title="You and your assistant" testId="you-panel">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          patch.mutate(
            { user_name: user.trim(), assistant_name: assistant.trim() || 'opentruffle', timezone: tz },
            {
              onSuccess: (next) => {
                synced.current = {
                  user_name: next.user_name,
                  assistant_name: next.assistant_name,
                  timezone: next.timezone,
                };
                setUser(next.user_name);
                setAssistant(next.assistant_name);
                setTz(next.timezone);
                toast.success('Saved');
              },
            },
          );
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Your name" value={user} onChange={(e) => setUser(e.target.value)} maxLength={100} />
          <TextField
            label="Assistant name"
            value={assistant}
            onChange={(e) => setAssistant(e.target.value)}
            maxLength={60}
            hint="Shown in the Ask bar and used when it talks about itself."
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={tzId} className="text-[13px] font-medium text-ink-2">
            Time zone
          </label>
          <TimezoneSelect id={tzId} value={tz} onChange={setTz} />
        </div>
        <div>
          <Button type="submit" variant="primary" size="sm" disabled={!dirty} loading={patch.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Panel>
  );
}

function PassphrasePanel() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: () => changePassphrase({ current, new: next }),
    onSuccess: () => {
      setCurrent('');
      setNext('');
      setConfirm('');
      setError(null);
      toast.success('Passphrase changed', { body: 'Use the new one the next time you sign in.' });
    },
    onError: (e) => setError(isWrongPassphrase(e) ? 'The current passphrase is not right.' : errorMessage(e)),
  });
  return (
    <Panel title="Passphrase" description="Used to sign in on new devices.">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const err = passphraseError(next, confirm);
          if (err) return setError(err);
          setError(null);
          change.mutate();
        }}
      >
        <TextField
          label="Current passphrase"
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          required
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            label="New passphrase"
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            hint={`At least ${MIN_PASSPHRASE} characters.`}
            required
          />
          <TextField
            label="Repeat the new passphrase"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            required
          />
        </div>
        {error ? (
          <p role="alert" className="text-[13.5px] text-stop">
            {error}
          </p>
        ) : null}
        <div>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            loading={change.isPending}
            disabled={!current || !next || !confirm}
          >
            Change passphrase
          </Button>
        </div>
      </form>
    </Panel>
  );
}

function PasskeysPanel() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: sk.passkeys,
    queryFn: ({ signal }) => api.call('GET /auth/passkeys', { signal }).then((r) => r.passkeys),
  });
  const [removing, askRemove, closeRemove] = useDialogState<Passkey>();
  const [label, setLabel] = useState('');
  const [reauthOpen, setReauthOpen] = useState(false);

  const onPasskeyAdded = () => {
    setLabel('');
    toast.success('Passkey added');
    void qc.invalidateQueries({ queryKey: sk.passkeys });
  };

  const add = useMutation({
    mutationFn: () => registerPasskey(label),
    onSuccess: onPasskeyAdded,
    onError: (e) => {
      if (isReauthRequired(e)) {
        setReauthOpen(true);
        return;
      }
      toast.error('Passkey not added', { body: e instanceof PasskeySetupError ? e.message : errorMessage(e) });
    },
  });

  const resumeAddAfterReauth = async (): Promise<ReauthContinueStep | undefined> => {
    const pendingLabel = label;
    const options = await fetchPasskeyRegistrationOptions(pendingLabel);
    try {
      await completePasskeyRegistration(options, pendingLabel);
      onPasskeyAdded();
      return undefined;
    } catch (e) {
      if (e instanceof PasskeySetupError && e.code === 'cancelled') {
        // iOS Safari / WebKit can drop transient user activation during Argon2id re-auth.
        // Keep the fresh options ready so one tap invokes navigator.credentials.create synchronously.
        return {
          title: 'Finish adding your passkey',
          body: 'Your sign-in is confirmed. Tap below to create your passkey with Face ID, Touch ID or your security key.',
          actionLabel: 'Continue with passkey',
          onAction: async () => {
            await completePasskeyRegistration(options, pendingLabel);
            onPasskeyAdded();
          },
        };
      }
      toast.error('Passkey not added', { body: e instanceof PasskeySetupError ? e.message : errorMessage(e) });
      return undefined;
    }
  };

  const remove = useMutation({
    mutationFn: (id: string) => api.call('DELETE /auth/passkeys/:id', { params: { id } }),
    onSuccess: () => {
      closeRemove();
      toast.success('Passkey removed');
      void qc.invalidateQueries({ queryKey: sk.passkeys });
    },
    onError: (e) => toast.error('Passkey not removed', { body: errorMessage(e) }),
  });
  const unavailable = passkeyUnavailableReason();
  const localhostUrl = localhostPasskeyUrl();
  return (
    <Panel title="Passkeys" description="Sign in with Face ID, Touch ID or a security key instead of the passphrase.">
      <Loaded query={query}>
        {(keys) =>
          keys.length === 0 ? (
            <p className="mb-3 text-[14px] text-ink-3">No passkeys yet.</p>
          ) : (
            <ul className="mb-3 flex flex-col" data-testid="passkey-list">
              {keys.map((k) => (
                <li key={k.id} className="flex items-center gap-3 border-line py-2.5 [&+&]:border-t">
                  <Fingerprint size={20} weight="duotone" className="shrink-0 text-accent" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[14.5px] text-ink">{k.label || 'Passkey'}</p>
                    <p className="text-[12.5px] text-ink-3">
                      Added {formatRelative(k.created_at)}
                      {k.last_used_at ? ` · last used ${formatRelative(k.last_used_at)}` : ' · never used'}
                    </p>
                  </div>
                  <Button size="sm" variant="ghost" icon={<Trash size={14} />} onClick={() => askRemove(k)}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
      {!unavailable ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            add.mutate();
          }}
        >
          <input
            aria-label="Passkey name"
            placeholder="Name, e.g. MacBook"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className={inputClass('min-w-0 flex-1 basis-56 sm:max-w-xs')}
          />
          <Button type="submit" size="md" icon={<Plus size={15} />} loading={add.isPending}>
            Add a passkey
          </Button>
        </form>
      ) : (
        <p className="text-[13.5px] text-ink-3" data-testid="passkey-unavailable">
          {unavailable}
          {localhostUrl ? (
            <>
              {' '}
              <a href={localhostUrl} className="font-medium text-accent underline">
                Open on localhost
              </a>
            </>
          ) : null}
        </p>
      )}
      <ReauthDialog
        open={reauthOpen}
        onClose={() => setReauthOpen(false)}
        description="Confirm your passphrase or an existing passkey to add a passkey."
        hasPasskeys={(query.data?.length ?? 0) > 0}
        onConfirmed={resumeAddAfterReauth}
      />
      <ConfirmDialog
        open={removing !== null}
        onClose={closeRemove}
        title="Remove this passkey?"
        body={`“${removing?.label || 'Passkey'}” will no longer sign in. You can add it again later.`}
        confirmLabel="Remove passkey"
        busy={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing.id)}
      />
    </Panel>
  );
}

function RecoveryPanel() {
  const [asking, setAsking] = useState(false);
  const [reauthOpen, setReauthOpen] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const regen = useMutation({
    mutationFn: () => api.call('POST /auth/recovery-codes'),
    // The answer holds the codes: do not keep it in the mutation cache once it is let go.
    gcTime: 0,
    onSuccess: (r) => {
      setAsking(false);
      setCodes(r.recovery_codes);
    },
    onError: (e) => {
      if (isReauthRequired(e)) {
        setAsking(false);
        setReauthOpen(true);
        return;
      }
      toast.error('New codes not made', { body: errorMessage(e) });
    },
  });
  /** Shown once: closing drops the codes from this page's state and from the mutation. */
  const closeCodes = () => {
    setCodes(null);
    regen.reset();
  };
  return (
    <Panel
      title="Recovery codes"
      description="Ten one-time codes that reset the passphrase if you forget it."
      actions={
        <Button size="sm" icon={<Key size={14} />} onClick={() => setAsking(true)}>
          Make new codes
        </Button>
      }
    >
      <p className="text-[13.5px] text-ink-3">The box only keeps a hash of each code, so they cannot be shown again.</p>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        title="Replace your recovery codes?"
        body="Every existing code stops working. Save the new ones somewhere safe."
        confirmLabel="Make new codes"
        tone="primary"
        busy={regen.isPending}
        onConfirm={() => regen.mutate()}
      />
      <ReauthDialog
        open={reauthOpen}
        onClose={() => setReauthOpen(false)}
        description="Confirm your passphrase or a passkey to make new recovery codes."
        onConfirmed={() => {
          regen.mutate();
          return undefined;
        }}
      />
      <Dialog
        open={codes !== null}
        onClose={closeCodes}
        title="Your new recovery codes"
        dismissible={false}
        className={SCROLL_DIALOG}
      >
        {codes ? (
          <div className="flex flex-col gap-4">
            <p className="text-[14.5px] text-ink-2">Each works once. They will not be shown again.</p>
            <RecoveryCodeList codes={codes} />
            <div className="flex justify-end">
              <Button variant="primary" onClick={closeCodes}>
                I saved them
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </Panel>
  );
}

function DeviceRow({ d, onRename, onRemove }: { d: Device; onRename: () => void; onRemove: () => void }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-line py-2.5 [&+&]:border-t">
      <div className="min-w-0 flex-1 basis-52">
        <p className="flex flex-wrap items-center gap-2 text-[14.5px] text-ink">
          <span className="truncate">{d.name}</span>
          {d.current ? <Badge tone="accent">This device</Badge> : null}
          {d.has_push ? <Badge tone={d.notify ? 'go' : 'muted'}>{d.notify ? 'Notifies' : 'Muted'}</Badge> : null}
        </p>
        <p className="text-[12.5px] text-ink-3">
          {d.last_seen_at ? `Seen ${formatRelative(d.last_seen_at)}` : 'Never seen'} · added{' '}
          {formatRelative(d.created_at)}
        </p>
      </div>
      {/* One group, so on a phone both buttons move under the name together. */}
      <div className="ml-auto flex shrink-0 gap-1">
        <Button size="sm" variant="ghost" icon={<PencilSimple size={14} />} onClick={onRename}>
          Rename
        </Button>
        <Button size="sm" variant="ghost" icon={<Trash size={14} />} onClick={onRemove}>
          {d.current ? 'Sign out' : 'Remove'}
        </Button>
      </div>
    </li>
  );
}

function DevicesPanel() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data: auth } = useAuthStatus();
  const query = useQuery({
    queryKey: sk.devices,
    queryFn: ({ signal }) => api.call('GET /devices', { signal }).then((r) => r.devices),
  });
  const [renaming, askRename, closeRename] = useDialogState<Device>();
  const [removing, askRemove, closeRemove] = useDialogState<Device>();
  const [name, setName] = useState('');
  useEffect(() => setName(renaming?.name ?? ''), [renaming]);
  const rename = useMutation({
    mutationFn: (v: { id: string; name: string }) =>
      api.call('PATCH /devices/:id', { params: { id: v.id }, body: { name: v.name } }),
    onSuccess: () => {
      closeRename();
      void qc.invalidateQueries({ queryKey: sk.devices });
    },
    onError: (e) => toast.error('Device not renamed', { body: errorMessage(e) }),
  });
  const remove = useMutation({
    mutationFn: (v: { id: string; current: boolean }) => api.call('DELETE /devices/:id', { params: { id: v.id } }),
    onSuccess: (_r, v) => {
      closeRemove();
      if (v.current) {
        clearLocalSession(qc, { setupComplete: true });
        void navigate({ to: '/login', replace: true });
        return;
      }
      toast.success('Device removed', { body: 'Its session ended and it will need to sign in again.' });
      void qc.invalidateQueries({ queryKey: sk.devices });
    },
    onError: (e) => toast.error('Device not removed', { body: errorMessage(e) }),
  });
  return (
    <Panel title="Devices" description="Everything signed in to this box.">
      <Loaded query={query}>
        {(devices) =>
          devices.length === 0 ? (
            <EmptyState title="No devices" />
          ) : (
            <ul data-testid="device-list">
              {[...devices]
                .sort(
                  (a, b) => Number(!!b.current) - Number(!!a.current) || (b.last_seen_at ?? 0) - (a.last_seen_at ?? 0),
                )
                .map((d) => (
                  <DeviceRow key={d.id} d={d} onRename={() => askRename(d)} onRemove={() => askRemove(d)} />
                ))}
            </ul>
          )
        }
      </Loaded>
      <Dialog open={renaming !== null} onClose={closeRename} title="Rename device" className={SCROLL_DIALOG}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (renaming && name.trim()) rename.mutate({ id: renaming.id, name: name.trim() });
          }}
        >
          <TextField
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={100}
            data-autofocus
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={closeRename}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={rename.isPending} disabled={!name.trim()}>
              Save
            </Button>
          </div>
        </form>
      </Dialog>
      <ConfirmDialog
        open={removing !== null}
        onClose={closeRemove}
        title={removing?.current ? 'Sign out this device?' : `Remove ${removing?.name ?? 'device'}?`}
        body={
          removing?.current
            ? 'You will need the passphrase or a passkey to sign in again here.'
            : 'It is signed out and stops getting notifications.'
        }
        confirmLabel={removing?.current ? 'Sign out' : 'Remove device'}
        busy={remove.isPending}
        onConfirm={() =>
          removing &&
          remove.mutate({
            id: removing.id,
            current: !!removing.current || (!!auth?.device_id && removing.id === auth.device_id),
          })
        }
      />
    </Panel>
  );
}

const SCOPES: readonly { value: ApiKeyScope; label: string; hint: string }[] = [
  { value: 'infer', label: 'Inference', hint: 'OpenAI-compatible /v1 API' },
  { value: 'mcp', label: 'MCP', hint: 'Drive the box from coding agents' },
  { value: 'shortcuts', label: 'Shortcuts', hint: 'iOS Shortcuts recipes' },
  { value: 'api', label: 'API', hint: 'The full app API' },
  { value: 'admin', label: 'Admin', hint: 'Settings and system actions' },
];

function ApiKeysPanel() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: sk.apiKeys,
    queryFn: ({ signal }) => api.call('GET /api-keys', { signal }).then((r) => r.keys),
  });
  const [creating, setCreating] = useState(false);
  const [reauthOpen, setReauthOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [scopes, setScopes] = useState<ApiKeyScope[]>(['infer']);
  const [created, setCreated] = useState<ApiKeyCreated | null>(null);
  const [revoking, askRevoke, closeRevoke] = useDialogState<{ id: string; label: string }>();
  const create = useMutation({
    mutationFn: () => api.call('POST /api-keys', { body: { label: label.trim(), scopes } }),
    // The answer holds the full key: do not keep it in the mutation cache once it is let go.
    gcTime: 0,
    onSuccess: (k) => {
      setCreating(false);
      setLabel('');
      setScopes(['infer']);
      setCreated(k);
      void qc.invalidateQueries({ queryKey: sk.apiKeys });
    },
    onError: (e) => {
      if (isReauthRequired(e)) {
        setCreating(false);
        setReauthOpen(true);
        return;
      }
      toast.error('Key not created', { body: errorMessage(e) });
    },
  });
  /** Shown once: closing drops the key from this page's state and from the mutation. */
  const closeCreated = () => {
    setCreated(null);
    create.reset();
  };
  const revoke = useMutation({
    mutationFn: (id: string) => api.call('DELETE /api-keys/:id', { params: { id } }),
    onSuccess: () => {
      closeRevoke();
      toast.success('Key revoked');
      void qc.invalidateQueries({ queryKey: sk.apiKeys });
    },
    onError: (e) => toast.error('Key not revoked', { body: errorMessage(e) }),
  });
  return (
    <Panel
      title="API keys"
      description="For the OpenAI-compatible API, MCP clients, Shortcuts and the ot CLI."
      actions={
        <Button size="sm" icon={<Plus size={14} />} onClick={() => setCreating(true)}>
          New key
        </Button>
      }
    >
      <Loaded query={query}>
        {(keys) => {
          const live = keys.filter((k) => k.revoked_at === null);
          return live.length === 0 ? (
            <p className="text-[14px] text-ink-3">No keys.</p>
          ) : (
            <ul data-testid="api-key-list">
              {live.map((k) => (
                <li
                  key={k.id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 border-line py-2.5 [&+&]:border-t"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-[14.5px] text-ink">{k.label}</p>
                    <p className="text-[12.5px] text-ink-3">
                      <code className="font-mono">{k.prefix}…</code> · {k.scopes.join(', ')} ·{' '}
                      {k.last_used_at ? `used ${formatRelative(k.last_used_at)}` : 'never used'}
                    </p>
                  </div>
                  <Button size="sm" variant="ghost" onClick={() => askRevoke({ id: k.id, label: k.label })}>
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          );
        }}
      </Loaded>
      <Dialog open={creating} onClose={() => setCreating(false)} title="New API key" className={SCROLL_DIALOG}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (label.trim() && scopes.length) create.mutate();
          }}
        >
          <TextField
            label="Name"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            maxLength={100}
            data-autofocus
          />
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-[13px] font-medium text-ink-2">Allowed to use</legend>
            {SCOPES.map((s) => (
              <label key={s.value} className="flex items-start gap-3 text-[14.5px] text-ink">
                <input
                  type="checkbox"
                  className="mt-1 size-4 accent-[var(--accent)]"
                  checked={scopes.includes(s.value)}
                  onChange={(e) =>
                    setScopes((cur) => (e.target.checked ? [...cur, s.value] : cur.filter((x) => x !== s.value)))
                  }
                />
                <span>
                  {s.label} <span className="text-[13px] text-ink-3">· {s.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setCreating(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={create.isPending}
              disabled={!label.trim() || scopes.length === 0}
            >
              Create key
            </Button>
          </div>
        </form>
      </Dialog>
      <Dialog
        open={created !== null}
        onClose={closeCreated}
        title="Copy your new key"
        dismissible={false}
        className={SCROLL_DIALOG}
      >
        {created ? (
          <div className="flex flex-col gap-4">
            <p className="text-[14.5px] text-ink-2">This is the only time the full key is shown.</p>
            <CopyField value={created.key} label="API key" />
            <div className="flex justify-end">
              <Button variant="primary" onClick={closeCreated}>
                Done
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
      <ReauthDialog
        open={reauthOpen}
        onClose={() => setReauthOpen(false)}
        description="Confirm your passphrase or a passkey to create this API key."
        onConfirmed={() => {
          create.mutate();
          return undefined;
        }}
      />
      <ConfirmDialog
        open={revoking !== null}
        onClose={closeRevoke}
        title={`Revoke “${revoking?.label ?? ''}”?`}
        body="Anything using this key stops working at once."
        confirmLabel="Revoke key"
        busy={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
      />
    </Panel>
  );
}

export function AccountSection() {
  return (
    <div>
      <SectionHeader title="Account" description="Who you are here, how you sign in, and what is signed in." />
      <YouPanel />
      <PassphrasePanel />
      <PasskeysPanel />
      <RecoveryPanel />
      <DevicesPanel />
      <ApiKeysPanel />
    </div>
  );
}
