import type { SecretKey } from '@opentruffle/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { TextField } from '../../components/ui/Field';
import { api } from '../../lib/api';
import { errorMessage, toast } from '../../lib/toast';
import { Badge } from './ui';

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
  const refresh = () => void qc.invalidateQueries({ queryKey: SECRETS_KEY });
  const save = useMutation({
    mutationFn: (v: string) => api.call('PUT /secrets/:key', { params: { key: vaultKey }, body: { value: v } }),
    onSuccess: () => {
      setValue('');
      refresh();
      toast.success(`${label} saved`, { body: `${what} can use it now.` });
    },
    onError: (e) => toast.error(`${label} not saved`, { body: errorMessage(e) }),
  });
  const remove = useMutation({
    mutationFn: () => api.call('DELETE /secrets/:key', { params: { key: vaultKey } }),
    onSuccess: () => {
      refresh();
      toast.success(`${label} removed`);
    },
    onError: (e) => toast.error(`${label} not removed`, { body: errorMessage(e) }),
  });
  return (
    <form
      className={cx('flex flex-wrap items-end gap-2', className)}
      data-testid={testId}
      data-set={isSet}
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim()) save.mutate(value.trim());
      }}
    >
      <TextField
        label={label}
        type={secret ? 'password' : 'text'}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={isSet ? 'Stored — type a new value to replace it' : placeholder}
        hint={
          isSet || hint ? (
            <>
              {isSet ? <Badge tone="accent">Stored in the vault</Badge> : null}
              {isSet && hint ? ' ' : null}
              {hint}
            </>
          ) : undefined
        }
        className="min-w-0 flex-1 basis-56"
        autoComplete="off"
        spellCheck={false}
      />
      <Button type="submit" size="sm" disabled={!value.trim() || save.isPending}>
        Save
      </Button>
      {isSet ? (
        <Button type="button" size="sm" variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate()}>
          Remove
        </Button>
      ) : null}
    </form>
  );
}
