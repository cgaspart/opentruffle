import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { api, isApiError } from '../../../lib/api';
import { loginErrorMessage, loginWithPasskey, loginWithPassphrase } from '../../../lib/auth';
import { errorMessage } from '../../../lib/toast';
import {
  creationOptionsFromJSON,
  credentialToJSON,
  localhostPasskeyUrl,
  passkeyUnavailableReason,
} from '../../../lib/webauthn';
import { ConfirmDialog } from '../ui';

type Prompt =
  | { kind: 'reauth'; response?: Record<string, unknown> }
  | { kind: 'continue'; publicKey: PublicKeyCredentialCreationOptions };

/** Settings and onboarding share one ceremony. Resume the rejected request if the session aged out. */
export function usePasskeyRegistration(label: string, onAdded: () => void, hasPasskeys = false) {
  const qc = useQueryClient();
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unavailable = passkeyUnavailableReason();
  const localhost = localhostPasskeyUrl();

  function close() {
    setPrompt(null);
    setError(null);
    setPassphrase('');
  }

  async function register(usePasskey = false) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const body = label.trim() ? { label: label.trim() } : {};
    let response = prompt?.kind === 'reauth' ? prompt.response : undefined;
    try {
      if (prompt?.kind === 'reauth') {
        if (usePasskey) await loginWithPasskey(qc, '');
        else await loginWithPassphrase(qc, passphrase, '');
        close();
      }
      if (!response) {
        const publicKey =
          prompt?.kind === 'continue'
            ? prompt.publicKey
            : creationOptionsFromJSON(await api.call('POST /auth/passkey/register/options', { body }));
        try {
          const cred = await navigator.credentials.create({ publicKey });
          if (!cred) throw new Error('Passkey setup was cancelled.');
          response = credentialToJSON(cred as PublicKeyCredential);
        } catch (e) {
          // A browser may need a fresh tap after sign-in. Reuse the unconsumed challenge.
          if (e instanceof DOMException && e.name === 'NotAllowedError' && prompt?.kind === 'reauth') {
            setPrompt({ kind: 'continue', publicKey });
            return;
          }
          if (e instanceof DOMException) {
            if (e.name === 'InvalidStateError') throw new Error('This device already has a passkey for this box.');
            if (e.name === 'NotAllowedError' || e.name === 'AbortError')
              throw new Error('Passkey setup was cancelled.');
          }
          throw e;
        }
      }
      const result = await api.call('POST /auth/passkey/register/verify', { body: { ...body, response } });
      if (!result.verified) throw new Error('The box did not accept that passkey.');
      close();
      onAdded();
    } catch (e) {
      if (isApiError(e, 403) && e.code === 'reauth_required') {
        setPrompt(response ? { kind: 'reauth', response } : { kind: 'reauth' });
      } else {
        setError(prompt?.kind === 'reauth' && !usePasskey ? loginErrorMessage(e) : errorMessage(e));
      }
    } finally {
      setBusy(false);
    }
  }

  const confirm = prompt?.kind === 'reauth';
  const warning = error && (
    <p role="alert" className="text-sm text-stop">
      {error}
    </p>
  );
  const feedback = unavailable ? (
    <p className="text-sm text-ink-3" data-testid="passkey-unavailable">
      {unavailable}{' '}
      {localhost && (
        <a className="font-medium text-accent underline" href={localhost}>
          Open on localhost
        </a>
      )}
    </p>
  ) : prompt ? (
    <ConfirmDialog
      open
      title={confirm ? 'Confirm it’s you' : 'Finish adding your passkey'}
      confirmLabel={confirm ? 'Confirm' : 'Continue with passkey'}
      tone="primary"
      busy={busy}
      onClose={() => !busy && close()}
      confirmDisabled={confirm && !passphrase}
      onConfirm={() => void register()}
    >
      {confirm && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (passphrase) void register();
          }}
        >
          <TextField
            label="Passphrase"
            type="password"
            autoComplete="current-password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
          />
          {hasPasskeys && (
            <Button disabled={busy} onClick={() => void register(true)}>
              Confirm with a passkey
            </Button>
          )}
        </form>
      )}
      {warning}
    </ConfirmDialog>
  ) : (
    warning
  );
  return { busy, start: () => void register(), available: !unavailable, feedback };
}
