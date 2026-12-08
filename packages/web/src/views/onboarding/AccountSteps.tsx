import type { AuthStatus } from '@opentruffle/shared';
import { Fingerprint, Sparkle } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { TextField } from '../../components/ui/Field';
import { OrbMark } from '../../components/ui/OrbMark';
import { api, isApiError } from '../../lib/api';
import { defaultDeviceName } from '../../lib/platform';
import { qk } from '../../lib/query';
import { errorMessage } from '../../lib/toast';
import { passkeysSupported } from '../../lib/webauthn';
import { PasskeySetupError, registerPasskey } from '../settings/account/passkey';
import { RecoveryCodeList } from '../settings/account/RecoveryCodes';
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
  const problem = passphraseError(pass, confirm);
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
            setError(
              isApiError(err, 409)
                ? 'This box is already set up. Sign in instead.'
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
          data-autofocus
        />
        <TextField
          label="Repeat it"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          error={touched ? problem : null}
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
  const supported = passkeysSupported();
  return (
    <StepFrame
      step="passkey"
      title="Add a passkey"
      lede="Sign in with Face ID, Touch ID or your device PIN instead of typing the passphrase."
      footer={
        supported ? (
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
                  await registerPasskey(defaultDeviceName());
                  next();
                } catch (e) {
                  setError(e instanceof PasskeySetupError ? e.message : errorMessage(e));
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
      {!supported ? (
        <p className="text-[15px] text-ink-2">
          This browser cannot create passkeys. You can add one later from another device under Settings → Account.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-[14px] text-stop">
          {error}
        </p>
      ) : null}
    </StepFrame>
  );
}

/**
 * Show the ten recovery codes and ask for one back. If the page was reloaded and the codes from
 * setup are gone, issue a fresh set (the earlier ones stop working).
 */
export function RecoveryStep({ next, codes: initial }: StepProps & { codes: string[] | null }) {
  const [codes, setCodes] = useState<string[] | null>(initial);
  const [issuing, setIssuing] = useState(false);
  const [issueError, setIssueError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState('');
  const [wrong, setWrong] = useState(false);
  const index = useMemo(() => (codes ? confirmIndex(codes) : 0), [codes]);

  const issue = async () => {
    setIssuing(true);
    setIssueError(null);
    try {
      const r = await api.call('POST /auth/recovery-codes');
      setCodes(r.recovery_codes);
    } catch (e) {
      setIssueError(errorMessage(e));
    } finally {
      setIssuing(false);
    }
  };
  // Issue once on arrival without codes. The ref keeps a double-mounted effect from issuing two
  // sets, which would show codes the second request had already invalidated.
  const issued = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: issue() must run once, not when its identity changes
  useEffect(() => {
    if (initial || issued.current) return;
    issued.current = true;
    void issue();
  }, []);

  if (!codes) {
    return (
      <StepFrame step="recovery" title="Recovery codes" lede="Preparing your codes…">
        {issueError ? (
          <div className="flex flex-col items-start gap-3">
            <p role="alert" className="text-[14px] text-stop">
              {issueError}
            </p>
            <Button onClick={() => void issue()} loading={issuing}>
              Try again
            </Button>
          </div>
        ) : null}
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
        initial
          ? 'If you forget the passphrase and lose your passkeys, one of these gets you back in. Each works once. Keep them away from this device.'
          : 'Here is a fresh set (any earlier codes no longer work). Each works once. Keep them away from this device.'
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
