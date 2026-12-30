import { Fingerprint } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, isApiError } from '../lib/api';
import { PasskeyError, reauthenticateWithPasskey, reauthenticateWithPassphrase } from '../lib/auth';
import { errorMessage } from '../lib/toast';
import { passkeyUnavailableReason } from '../lib/webauthn';
import { Button } from './ui/Button';
import { TextField } from './ui/Field';
import { Dialog } from './ui/Overlay';

/** True when a sensitive route rejected a session older than `RECENT_SIGN_IN_MS` (10 min). */
export function isReauthRequired(e: unknown): boolean {
  return isApiError(e, 403) && e.code === 'reauth_required';
}

/** Optional follow-up step shown inside the dialog (e.g. a fresh tap for iOS Safari WebAuthn). */
export interface ReauthContinueStep {
  title: string;
  body: string;
  actionLabel: string;
  onAction: () => Promise<void>;
}

const PASSKEYS_KEY = ['auth', 'passkeys'] as const;

function reauthErrorMessage(e: unknown): string {
  if (isApiError(e, 401)) return 'That passphrase is not right.';
  if (isApiError(e, 429)) return 'Too many attempts. Wait a minute, then try again.';
  if (e instanceof PasskeyError) return e.message;
  return errorMessage(e);
}

/**
 * In-place re-authentication dialog for routes guarded by `RECENT_SIGN_IN_MS` (passkey setup,
 * recovery codes, API keys, vault secrets, restore, factory reset). Preserves the current device
 * and resumes the pending action automatically once confirmed.
 */
export function ReauthDialog({
  open,
  onClose,
  title = 'Confirm it’s you',
  description = 'Sign in again to continue. Your current session stays on this device.',
  hasPasskeys,
  onConfirmed,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  /** Override whether the account has a registered passkey (otherwise fetched lazily on open). */
  hasPasskeys?: boolean;
  onConfirmed: () => ReauthContinueStep | undefined | Promise<ReauthContinueStep | undefined>;
}) {
  const qc = useQueryClient();
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState<'passphrase' | 'passkey' | 'continue' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [continueStep, setContinueStep] = useState<ReauthContinueStep | null>(null);

  const passkeysQuery = useQuery({
    queryKey: PASSKEYS_KEY,
    queryFn: ({ signal }) => api.call('GET /auth/passkeys', { signal }).then((r) => r.passkeys),
    enabled: open && hasPasskeys === undefined,
  });

  useEffect(() => {
    if (!open) {
      setPassphrase('');
      setBusy(null);
      setError(null);
      setContinueStep(null);
    }
  }, [open]);

  const passkeyAvailable =
    passkeyUnavailableReason() === null &&
    (hasPasskeys !== undefined ? hasPasskeys : (passkeysQuery.data?.length ?? 0) > 0);

  const finishConfirm = async () => {
    const next = await onConfirmed();
    if (next) {
      setContinueStep(next);
      setError(null);
      return;
    }
    onClose();
  };

  const submitPassphrase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passphrase || busy) return;
    setBusy('passphrase');
    setError(null);
    try {
      await reauthenticateWithPassphrase(qc, passphrase);
      setPassphrase('');
      await finishConfirm();
    } catch (err) {
      setError(reauthErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const submitPasskey = async () => {
    if (busy) return;
    setBusy('passkey');
    setError(null);
    try {
      await reauthenticateWithPasskey(qc);
      await finishConfirm();
    } catch (err) {
      setError(reauthErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const runContinue = async () => {
    if (!continueStep || busy) return;
    setBusy('continue');
    setError(null);
    try {
      await continueStep.onAction();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => !busy && onClose()}
      title={continueStep ? continueStep.title : title}
      className="max-h-[min(86dvh,calc(var(--viewport-h)-2rem))] overflow-y-auto"
    >
      {continueStep ? (
        <div className="flex flex-col gap-4" data-testid="reauth-continue">
          <p className="text-[14.5px] text-ink-2">{continueStep.body}</p>
          {error ? (
            <p role="alert" className="text-[13.5px] text-stop">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" disabled={busy !== null} onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={<Fingerprint size={17} />}
              loading={busy === 'continue'}
              onClick={() => void runContinue()}
              data-autofocus
            >
              {continueStep.actionLabel}
            </Button>
          </div>
        </div>
      ) : (
        <form className="flex flex-col gap-4" onSubmit={(e) => void submitPassphrase(e)} data-testid="reauth-dialog">
          <p className="text-[14.5px] text-ink-2">{description}</p>
          <TextField
            label="Passphrase"
            type="password"
            autoComplete="current-password"
            value={passphrase}
            onChange={(e) => {
              setPassphrase(e.target.value);
              if (error) setError(null);
            }}
            data-autofocus
          />
          {error ? (
            <p role="alert" className="text-[13.5px] text-stop">
              {error}
            </p>
          ) : null}
          {passkeyAvailable ? (
            <Button
              type="button"
              icon={<Fingerprint size={17} />}
              loading={busy === 'passkey'}
              disabled={busy !== null}
              onClick={() => void submitPasskey()}
            >
              Confirm with a passkey
            </Button>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={busy !== null} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={busy === 'passphrase'}
              disabled={!passphrase || busy !== null}
            >
              Confirm
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
