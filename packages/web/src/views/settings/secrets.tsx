import type { SecretKey } from '@opentruffle/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { isReauthRequired, ReauthDialog } from '../../components/ReauthDialog';
import { Button } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { TextField } from '../../components/ui/Field';
import { api } from '../../lib/api';
import { errorMessage, toast } from '../../lib/toast';
import { Badge, ConfirmDialog } from './ui';

/**
 * Credentials the box keeps in its vault for other packages (the shared `SecretKey`s): listed,
 * set or not but never the value, by `GET /secrets`, written with `PUT /secrets/:key` and removed
 * with `DELETE /secrets/:key`. Settings → Privacy (frontier and search keys), Notifications
 * (Telegram, ntfy) and Ambient (Home Assistant) all use these fields.
 */
export const SECRETS_KEY = ['secrets'] as const;

/** Which secrets hold a value (shared by every field on the page). */
export function useSecretStatus() {
  return useQuery({
    queryKey: SECRETS_KEY,
    queryFn: async ({ signal }) => (await api.call('GET /secrets', { signal })).secrets,
    staleTime: 30_000,
  });
}

export function useSecretIsSet(key: SecretKey): boolean {
  return useSecretStatus().data?.find((x) => x.key === key)?.set === true;
}

/** Set, replace or remove one vault secret. The stored value is never shown. */
export function SecretField({
  vaultKey,
  label,
  what,
  hint,
  placeholder,
  secret = true,
  className,
  testId,
}: {
  vaultKey: SecretKey;
  /** Field label, e.g. "Bot token". */
  label: string;
  /** Who uses it, for the toasts ("Telegram can use it now."). */
  what: string;
  hint?: string;
  placeholder?: string;
  /** Hide what is typed (tokens, passwords); false for e.g. a URL or a user name. */
  secret?: boolean;
  className?: string;
  testId?: string;
}) {
  const qc = useQueryClient();
  const isSet = useSecretIsSet(vaultKey);
  const [value, setValue] = useState('');
  const [pendingSave, setPendingSave] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const hintId = useId();
  const refresh = () => void qc.invalidateQueries({ queryKey: SECRETS_KEY });
  const save = useMutation({
    mutationFn: (v: string) => api.call('PUT /secrets/:key', { params: { key: vaultKey }, body: { value: v } }),
    onSuccess: () => {
      setValue('');
      setPendingSave(null);
      refresh();
      toast.success(`${label} saved`, { body: `${what} can use it now.` });
    },
    onError: (e, v) => {
      if (isReauthRequired(e)) {
        setPendingSave(v);
        return;
      }
      toast.error(`${label} not saved`, { body: errorMessage(e) });
    },
  });
  const remove = useMutation({
    mutationFn: () => api.call('DELETE /secrets/:key', { params: { key: vaultKey } }),
    onSuccess: () => {
      setRemoving(false);
      refresh();
      toast.success(`${label} removed`);
    },
    onError: (e) => toast.error(`${label} not removed`, { body: errorMessage(e) }),
  });
  const hasHint = isSet || !!hint;
  return (
    <>
      <form
        className={cx('flex flex-col gap-1.5', className)}
        data-testid={testId}
        data-set={isSet}
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) save.mutate(value.trim());
        }}
      >
        {/* The buttons line up with the field; the hint goes under both. */}
        <div className="flex flex-wrap items-end gap-x-2 gap-y-1.5">
          <TextField
            label={label}
            type={secret ? 'password' : 'text'}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={isSet ? 'Stored — type a new value to replace it' : placeholder}
            aria-describedby={hasHint ? hintId : undefined}
            className="min-w-0 flex-1 basis-56"
            autoComplete="off"
            spellCheck={false}
          />
          <div className="flex h-12 items-center gap-1">
            <Button type="submit" disabled={!value.trim()} loading={save.isPending}>
              Save
            </Button>
            {isSet ? (
              <Button type="button" variant="ghost" onClick={() => setRemoving(true)}>
                Remove
              </Button>
            ) : null}
          </div>
        </div>
        {hasHint ? (
          <p id={hintId} className="text-[13px] text-ink-3">
            {isSet ? <Badge tone="accent">Stored in the vault</Badge> : null}
            {isSet && hint ? ' ' : null}
            {hint}
          </p>
        ) : null}
      </form>
      <ReauthDialog
        open={pendingSave !== null}
        onClose={() => setPendingSave(null)}
        description={`Confirm your passphrase or a passkey to save ${label}.`}
        onConfirmed={() => {
          const next = pendingSave;
          setPendingSave(null);
          if (next) save.mutate(next);
          return undefined;
        }}
      />
      <ConfirmDialog
        open={removing}
        onClose={() => setRemoving(false)}
        title={`Remove ${label}?`}
        body={`${what} can no longer use it. The stored value is deleted from the box’s vault; to use it again, enter it again.`}
        confirmLabel="Remove"
        busy={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </>
  );
}
