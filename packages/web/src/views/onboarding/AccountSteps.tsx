import type { AuthStatus } from '@opentruffle/shared';
import { Fingerprint, Sparkle } from '@phosphor-icons/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { isReauthRequired, type ReauthContinueStep, ReauthDialog } from '../../components/ReauthDialog';
import { Button } from '../../components/ui/Button';
import { TextField } from '../../components/ui/Field';
import { OrbMark } from '../../components/ui/OrbMark';
import { api, isApiError } from '../../lib/api';
import { defaultDeviceName } from '../../lib/platform';
import { qk } from '../../lib/query';
import { errorMessage } from '../../lib/toast';
import { localhostPasskeyUrl, passkeyUnavailableReason } from '../../lib/webauthn';
import {
  completePasskeyRegistration,
  fetchPasskeyRegistrationOptions,
  PasskeySetupError,
  registerPasskey,
} from '../settings/account/passkey';
import { RecoveryCodeList } from '../settings/account/RecoveryCodes';
import { ConfirmDialog } from '../settings/ui';
import { codesMatch, confirmIndex, detectTimezone, MIN_PASSPHRASE, passphraseError, passphraseStrength } from './flow';
import { SkipButton, StepFrame } from './StepFrame';

export interface StepProps {
  next: () => void;
  back?: (() => void) | null;
}

export function WelcomeStep({ next }: StepProps) {
  return (
    <section className="flex flex-col gap-6" data-testid="onboarding-welcome" aria-labelledby="ob-welcome-title">
      <OrbMark size={64} live />
      <div>
        <h1 id="ob-welcome-title" className="font-serif text-[44px] leading-[1.02] tracking-[-0.025em] text-ink">
          Hello.
        </h1>
        <p className="mt-3 max-w-[36ch] text-[17px] text-ink-2">
          This box is about to become your assistant. It runs entirely here, learns from your day, and gets better while
          you sleep.
        </p>
      </div>
      <ul className="flex flex-col gap-2 text-[15px] text-ink-2">
        <li>About ten minutes to set up.</li>
        <li>Nothing leaves the box unless you connect it.</li>
      </ul>
      <Button
        variant="primary"
        size="lg"
        className="self-start"
        icon={<Sparkle size={18} />}
        onClick={next}
        data-autofocus
      >
        Get started
      </Button>
    </section>
  );
}

/** Mark this device signed in after `POST /auth/setup` (mirrors lib/auth's sign-in). */
async function adoptSession(qc: ReturnType<typeof useQueryClient>, deviceId: string): Promise<void> {
  qc.setQueryData<AuthStatus>(qk.authStatus, { setup_complete: true, authenticated: true, device_id: deviceId });
  await qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
}

const STRENGTH_LABEL = { weak: 'Weak', fair: 'Fair', strong: 'Strong' } as const;

export function PassphraseStep({ next, back, onCodes }: StepProps & { onCodes: (codes: string[]) => void }) {
  const qc = useQueryClient();
  const [pass, setPass] = useState('');
  const [confirm, setConfirm] = useState('');
  const [device, setDevice] = useState(() => defaultDeviceName());
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [alreadySetup, setAlreadySetup] = useState(false);
  const problem = passphraseError(pass, confirm);
  // The length rules are about the first field; only a mismatch belongs under the second.
  const lengthProblem = passphraseError(pass, pass);
  const strength = pass.length >= MIN_PASSPHRASE ? passphraseStrength(pass) : null;
  return (
    <StepFrame
      step="passphrase"
      title="Choose a passphrase"
      lede="It unlocks the box from any browser. A few unrelated words are easy to remember and hard to guess."
      onBack={busy ? null : back}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setTouched(true);
          if (problem) return;
          setBusy(true);
          setError(null);
          setAlreadySetup(false);
          try {
            const res = await api.call('POST /auth/setup', {
              body: {
                passphrase: pass,
                device_name: device.trim() || defaultDeviceName(),
                timezone: detectTimezone(),
              },
            });
            onCodes(res.recovery_codes);
            await adoptSession(qc, res.session.device_id);
            next();
          } catch (err) {
            const conflict = isApiError(err, 409);
            setAlreadySetup(conflict);
            setError(
              conflict
                ? 'This box is already set up.'
                : isApiError(err, 429)
                  ? 'Too many attempts. Wait a minute, then try again.'
                  : errorMessage(err),
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        <TextField
          label="Passphrase"
          type="password"
          autoComplete="new-password"
          value={pass}
          onChange={(e) => setPass(e.target.value)}
          hint={
            strength
              ? `Strength: ${STRENGTH_LABEL[strength]}`
              : `At least ${MIN_PASSPHRASE} characters, for example “copper lantern rain sixty”.`
          }
          error={touched ? lengthProblem : null}
          data-autofocus
        />
        <TextField
          label="Repeat it"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          error={touched && !lengthProblem ? problem : null}
        />
        <TextField
          label="This device"
          value={device}
          onChange={(e) => setDevice(e.target.value)}
          maxLength={100}
          hint="Shown in Settings, so you can recognise it later."
        />
        {error ? (
          <p role="alert" className="text-[14px] text-stop">
            {error}
            {alreadySetup ? (
              <>
                {' '}
                <Link to="/login" className="font-medium text-accent underline">
                  Sign in instead
                </Link>
              </>
            ) : null}
          </p>
        ) : null}
        <Button type="submit" variant="primary" size="lg" loading={busy}>
          Create passphrase
        </Button>
      </form>
    </StepFrame>
  );
}

export function PasskeyStep({ next }: StepProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reauthOpen, setReauthOpen] = useState(false);
  const unavailable = passkeyUnavailableReason();
  const localhostUrl = localhostPasskeyUrl();
  const label = defaultDeviceName();

  const resumeAfterReauth = async (): Promise<ReauthContinueStep | undefined> => {
    const options = await fetchPasskeyRegistrationOptions(label);
    try {
      await completePasskeyRegistration(options, label);
      next();
      return undefined;
    } catch (e) {
      if (e instanceof PasskeySetupError && e.code === 'cancelled') {
        return {
          title: 'Finish adding your passkey',
          body: 'Your sign-in is confirmed. Tap below to create your passkey with Face ID, Touch ID or your device PIN.',
          actionLabel: 'Continue with passkey',
          onAction: async () => {
            await completePasskeyRegistration(options, label);
            next();
          },
        };
      }
      setError(e instanceof PasskeySetupError ? e.message : errorMessage(e));
      return undefined;
    }
  };

  return (
    <StepFrame
      step="passkey"
      title="Add a passkey"
      lede="Sign in with Face ID, Touch ID or your device PIN instead of typing the passphrase."
      footer={
        !unavailable ? (
          <>
            <SkipButton onClick={next} />
            <Button
              variant="primary"
              size="lg"
              icon={<Fingerprint size={18} />}
              loading={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  await registerPasskey(label);
                  next();
                } catch (e) {
                  if (isReauthRequired(e)) {
                    setReauthOpen(true);
                  } else {
                    setError(e instanceof PasskeySetupError ? e.message : errorMessage(e));
                  }
                } finally {
                  setBusy(false);
                }
              }}
            >
              Add passkey
            </Button>
          </>
        ) : (
          <Button variant="primary" size="lg" onClick={next}>
            Continue
          </Button>
        )
      }
    >
      {unavailable ? (
        <p className="text-[15px] text-ink-2">
          {unavailable}
          {localhostUrl ? (
            <>
              {' '}
              <a href={localhostUrl} className="font-medium text-accent underline">
                Open on localhost
              </a>
            </>
          ) : (
            ' You can add one later under Settings → Account.'
          )}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-[14px] text-stop">
          {error}
        </p>
      ) : null}
      <ReauthDialog
        open={reauthOpen}
        onClose={() => setReauthOpen(false)}
        description="Confirm your passphrase to add a passkey."
        onConfirmed={resumeAfterReauth}
      />
    </StepFrame>
  );
}

/**
 * Show the ten recovery codes from setup and ask for one back. The codes live in the parent, so
 * Back and forward show the same set. When this browser no longer has them (a reload, another
 * browser, the Home Screen app), nothing is issued on its own: the person either already saved
 * them, or asks for a new set knowing the old codes stop working.
 */
export function RecoveryStep({
  next,
  codes,
  onCodes,
}: StepProps & { codes: string[] | null; onCodes: (codes: string[]) => void }) {
  const [regenerated, setRegenerated] = useState(false);
  const [asking, setAsking] = useState(false);
  const [reauthOpen, setReauthOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState('');
  const [wrong, setWrong] = useState(false);
  const index = useMemo(() => (codes ? confirmIndex(codes) : 0), [codes]);

  const issue = useMutation({
    mutationFn: () => api.call('POST /auth/recovery-codes'),
    onSuccess: (r) => {
      onCodes(r.recovery_codes);
      setRegenerated(true);
      setAsking(false);
      setConfirming(false);
      setTyped('');
      setWrong(false);
    },
    onError: (e) => {
      if (isReauthRequired(e)) {
        setAsking(false);
        setReauthOpen(true);
      }
    },
  });

  const regenerate = (
    <>
      <ConfirmDialog
        open={asking}
        onClose={() => !issue.isPending && setAsking(false)}
        title="Make new recovery codes?"
        body="The codes you saved before stop working right away. Save the new ones before you continue."
        confirmLabel="Make new codes"
        busy={issue.isPending}
        onConfirm={() => issue.mutate()}
      >
        {issue.isError && !isReauthRequired(issue.error) ? (
          <p role="alert" className="text-[14px] text-stop">
            {errorMessage(issue.error)}
          </p>
        ) : null}
      </ConfirmDialog>
      <ReauthDialog
        open={reauthOpen}
        onClose={() => setReauthOpen(false)}
        description="Confirm your passphrase or a passkey to make new recovery codes."
        onConfirmed={() => {
          issue.mutate();
          return undefined;
        }}
      />
    </>
  );

  if (!codes) {
    return (
      <StepFrame
        step="recovery"
        title="Recovery codes"
        lede="Your recovery codes were shown when this box was set up. If you saved them, you are done here."
        footer={
          <>
            <Button variant="ghost" onClick={() => setAsking(true)}>
              Make a new set
            </Button>
            <Button variant="primary" size="lg" onClick={next} data-autofocus>
              I have them
            </Button>
          </>
        }
      >
        <p className="text-[15px] text-ink-2">
          Lost them? Make a new set. The old codes stop working as soon as the new ones exist.
        </p>
        {regenerate}
      </StepFrame>
    );
  }

  if (confirming) {
    const code = codes[index]!;
    return (
      <StepFrame
        step="recovery"
        title="Check you saved them"
        lede={`Type code number ${index + 1} from your list.`}
        onBack={() => {
          setConfirming(false);
          setTyped('');
          setWrong(false);
        }}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (codesMatch(typed, code)) next();
            else setWrong(true);
          }}
        >
          <TextField
            label={`Code ${index + 1}`}
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
              setWrong(false);
            }}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            error={wrong ? 'That does not match. Look at the list again.' : null}
            data-autofocus
          />
          <Button type="submit" variant="primary" size="lg" disabled={!typed.trim()}>
            Confirm
          </Button>
        </form>
      </StepFrame>
    );
  }

  return (
    <StepFrame
      step="recovery"
      title="Save your recovery codes"
      lede={
        regenerated
          ? 'Here is a fresh set (any earlier codes no longer work). Each works once. Keep them away from this device.'
          : 'If you forget the passphrase and lose your passkeys, one of these gets you back in. Each works once. Keep them away from this device.'
      }
      footer={
        <Button variant="primary" size="lg" onClick={() => setConfirming(true)}>
          I saved them
        </Button>
      }
    >
      <RecoveryCodeList codes={codes} />
    </StepFrame>
  );
}
