import { Copy, DownloadSimple, Fingerprint, Key } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { Button, buttonClass } from '../../components/ui/Button';
import { TextField } from '../../components/ui/Field';
import { OrbMark } from '../../components/ui/OrbMark';
import { Spinner } from '../../components/ui/Spinner';
import { isApiError } from '../../lib/api';
import {
  loginErrorMessage,
  loginWithPasskey,
  loginWithPassphrase,
  PasskeyError,
  recoverWithCode,
  safeRedirect,
  useAuthStatus,
} from '../../lib/auth';
import { defaultDeviceName, isTouchPrimary, prefersReducedMotion } from '../../lib/platform';
import { localhostPasskeyUrl, passkeyUnavailableReason } from '../../lib/webauthn';
import { GradientCanvas } from '../../shell/GradientCanvas';

type Mode = 'passphrase' | 'recovery' | 'codes';

/** Where a failure is shown: under the field it is about, or under the form when it is about none. */
type ErrorAt = 'passphrase' | 'code' | 'next' | 'confirm' | 'form';

function FormError({ text }: { text: string | null }) {
  return text ? (
    <p className="text-[13px] text-stop" role="alert">
      {text}
    </p>
  ) : null;
}

function DeviceName({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <TextField
        label="Device name"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        maxLength={100}
        hint="Shown in Settings, so you can recognise this device later."
      />
    );
  }
  return (
    <p className="text-[13.5px] text-ink-3">
      Signing in on <span className="text-ink-2">{value || 'this device'}</span>.{' '}
      <button type="button" className="font-medium text-accent hover:underline" onClick={() => setEditing(true)}>
        Rename
      </button>
    </p>
  );
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = codes.join('\n');
  const download = () => {
    const url = URL.createObjectURL(new Blob([`${text}\n`], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'opentruffle-recovery-codes.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="@container flex flex-col gap-5" data-testid="recovery-codes">
      <div>
        <h1 className="font-serif text-[34px] leading-[1.08] tracking-[-0.015em] text-ink">Your new recovery codes</h1>
        <p className="mt-2 text-[15.5px] text-ink-2">
          The old codes no longer work. Each of these works once. Keep them somewhere safe, away from this device.
        </p>
      </div>
      {/* Two columns where two whole codes fit; one on a narrow phone, so no code breaks. */}
      <ol className="glass grid @sm:grid-cols-2 grid-cols-1 gap-x-6 gap-y-2 rounded-[22px] px-5 py-4 font-mono text-[15px] text-ink">
        {codes.map((c) => (
          <li key={c} className="whitespace-nowrap tabular-nums">
            {c}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          icon={<Copy size={14} />}
          onClick={() =>
            void navigator.clipboard
              ?.writeText(text)
              .then(() => setCopied(true))
              .catch(() => setCopied(false))
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button size="sm" icon={<DownloadSimple size={14} />} onClick={download}>
          Download
        </Button>
      </div>
      <label className="flex items-center gap-3 text-[15px] text-ink">
        <input
          type="checkbox"
          checked={saved}
          onChange={(e) => setSaved(e.target.checked)}
          className="size-5 accent-[var(--accent)]"
        />
        I saved these codes
      </label>
      <Button variant="primary" size="lg" disabled={!saved} onClick={onDone}>
        Continue
      </Button>
    </div>
  );
}

/** Sign in (§1.6 D7): passphrase, passkey, or a recovery code that sets a new passphrase. */
export function LoginView() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { redirect } = useSearch({ strict: false }) as { redirect?: string };
  const target = safeRedirect(redirect);
  const status = useAuthStatus();
  const localhost = localhostPasskeyUrl();
  const [mode, setMode] = useState<Mode>('passphrase');
  const [passphrase, setPassphrase] = useState('');
  const [device, setDevice] = useState(() => defaultDeviceName());
  const [code, setCode] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState<'pass' | 'key' | 'recovery' | null>(null);
  const [error, setError] = useState<{ at: ErrorAt; text: string } | null>(null);
  const errorAt = (at: ErrorAt) => (error?.at === at ? error.text : null);
  const [codes, setCodes] = useState<string[]>([]);

  const go = () => void navigate({ href: target, replace: true });

  // Already signed in on arrival. While a sign-in is in flight the handler navigates itself (and a
  // recovery must stay here to show the new codes).
  useEffect(() => {
    if (status.data?.authenticated && mode !== 'codes' && busy === null) void navigate({ href: target, replace: true });
  }, [status.data?.authenticated, mode, busy, navigate, target]);

  const signIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passphrase || busy) return;
    setBusy('pass');
    setError(null);
    try {
      await loginWithPassphrase(qc, passphrase, device);
      go();
    } catch (err) {
      setError({ at: 'passphrase', text: loginErrorMessage(err) });
      setBusy(null);
    }
  };

  const signInWithPasskey = async () => {
    setBusy('key');
    setError(null);
    try {
      await loginWithPasskey(qc, device);
      go();
    } catch (err) {
      // Not the passphrase field's doing: a passkey failure is shown under the form.
      setError({ at: 'form', text: err instanceof PasskeyError ? err.message : loginErrorMessage(err) });
      setBusy(null);
    }
  };

  const recover = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (next.length < 10) {
      setError({ at: 'next', text: 'Use at least 10 characters for the new passphrase.' });
      return;
    }
    if (next !== confirm) {
      setError({ at: 'confirm', text: 'The two passphrases do not match.' });
      return;
    }
    setBusy('recovery');
    setError(null);
    try {
      const fresh = await recoverWithCode(qc, code, next, device);
      setCodes(fresh);
      setMode('codes');
    } catch (err) {
      setError(
        isApiError(err, 401)
          ? { at: 'code', text: 'That recovery code is not valid or was already used.' }
          : { at: 'form', text: loginErrorMessage(err) },
      );
    } finally {
      setBusy(null);
    }
  };

  const notSetUp = status.data && !status.data.setup_complete;

  return (
    <div className="relative min-h-[var(--viewport-h)]">
      <GradientCanvas mood={busy ? 'thinking' : 'idle'} />
      <main className="safe-x-page relative z-10 mx-auto flex min-h-[var(--viewport-h)] w-full max-w-[440px] flex-col justify-center pt-[max(2.5rem,env(safe-area-inset-top))] pb-[max(2.5rem,env(safe-area-inset-bottom))] [@media(max-height:680px)]:pt-[max(1.25rem,env(safe-area-inset-top))] [@media(max-height:680px)]:pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        {status.isLoading ? (
          <div className="flex justify-center text-ink-3">
            <Spinner size={22} />
          </div>
        ) : notSetUp ? (
          <div className="flex flex-col gap-4">
            <OrbMark size={56} />
            <h1 className="font-serif text-[38px] leading-[1.05] tracking-[-0.02em] text-ink">This box is new.</h1>
            <p className="text-[16px] text-ink-2">Set it up to create your passphrase and meet your assistant.</p>
            <Link to="/onboarding" className={buttonClass('primary', 'lg', 'self-start')}>
              Set up this box
            </Link>
          </div>
        ) : (
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={mode}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: prefersReducedMotion() ? 0 : 0.14, ease: [0.22, 1, 0.36, 1] }}
            >
              {mode === 'codes' ? (
                <RecoveryCodes codes={codes} onDone={go} />
              ) : (
                <div className="flex flex-col gap-6">
                  <div className="flex flex-col gap-4">
                    <OrbMark size={56} live={busy !== null} />
                    <h1 className="font-serif text-[40px] leading-[1.04] tracking-[-0.02em] text-ink">
                      {mode === 'recovery' ? 'Recover access.' : 'Welcome back.'}
                    </h1>
                    <p className="text-[16px] text-ink-2">
                      {mode === 'recovery'
                        ? 'Enter one of your recovery codes and choose a new passphrase.'
                        : 'Unlock the assistant that lives on your box.'}
                    </p>
                  </div>

                  {mode === 'passphrase' ? (
                    <form className="flex flex-col gap-4" onSubmit={signIn}>
                      <TextField
                        label="Passphrase"
                        type="password"
                        autoComplete="current-password"
                        value={passphrase}
                        onChange={(e) => setPassphrase(e.target.value)}
                        error={errorAt('passphrase')}
                        data-autofocus
                        autoFocus={!isTouchPrimary()}
                      />
                      <DeviceName value={device} onChange={setDevice} />
                      <Button
                        type="submit"
                        variant="primary"
                        size="lg"
                        loading={busy === 'pass'}
                        disabled={!passphrase || busy !== null}
                      >
                        Sign in
                      </Button>
                      {passkeyUnavailableReason() === null ? (
                        <Button
                          size="lg"
                          onClick={() => void signInWithPasskey()}
                          loading={busy === 'key'}
                          disabled={busy !== null}
                          icon={<Fingerprint size={18} />}
                        >
                          Sign in with a passkey
                        </Button>
                      ) : localhost ? (
                        <a className="text-sm text-accent underline" href={localhost}>
                          Open on localhost to use passkeys
                        </a>
                      ) : null}
                      <FormError text={errorAt('form')} />
                      <button
                        type="button"
                        className="self-start text-[14px] font-medium text-accent hover:underline"
                        onClick={() => {
                          setError(null);
                          setMode('recovery');
                        }}
                      >
                        Use a recovery code
                      </button>
                    </form>
                  ) : (
                    <form className="flex flex-col gap-4" onSubmit={recover}>
                      <TextField
                        label="Recovery code"
                        value={code}
                        onChange={(e) => setCode(e.target.value)}
                        autoComplete="one-time-code"
                        autoCapitalize="characters"
                        spellCheck={false}
                        error={errorAt('code')}
                        required
                        autoFocus
                      />
                      <TextField
                        label="New passphrase"
                        type="password"
                        autoComplete="new-password"
                        value={next}
                        onChange={(e) => setNext(e.target.value)}
                        hint="At least 10 characters. A few unrelated words work well."
                        error={errorAt('next')}
                        required
                      />
                      <TextField
                        label="Repeat the new passphrase"
                        type="password"
                        autoComplete="new-password"
                        value={confirm}
                        onChange={(e) => setConfirm(e.target.value)}
                        error={errorAt('confirm')}
                        required
                      />
                      <DeviceName value={device} onChange={setDevice} />
                      <FormError text={errorAt('form')} />
                      <Button
                        type="submit"
                        variant="primary"
                        size="lg"
                        loading={busy === 'recovery'}
                        icon={<Key size={17} />}
                        disabled={!code || !next || !confirm || busy !== null}
                      >
                        Reset passphrase
                      </Button>
                      <button
                        type="button"
                        className="self-start text-[14px] font-medium text-accent hover:underline"
                        onClick={() => {
                          setError(null);
                          setMode('passphrase');
                        }}
                      >
                        Back to sign in
                      </button>
                    </form>
                  )}
                </div>
              )}
            </motion.div>
          </AnimatePresence>
        )}
      </main>
    </div>
  );
}
