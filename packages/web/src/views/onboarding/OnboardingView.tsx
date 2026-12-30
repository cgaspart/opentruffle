import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, useNavigate } from '@tanstack/react-router';
import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useEffect, useState } from 'react';
import { Spinner } from '../../components/ui/Spinner';
import { api } from '../../lib/api';
import { settingsQuery, useAuthStatus } from '../../lib/auth';
import { applySendResult } from '../../lib/convo';
import { isStandalone, prefersReducedMotion } from '../../lib/platform';
import { qk } from '../../lib/query';
import { errorMessage, toast } from '../../lib/toast';
import { GradientCanvas } from '../../shell/GradientCanvas';
import { PasskeyStep, PassphraseStep, RecoveryStep, WelcomeStep } from './AccountSteps';
import { introPrompt, loadSavedStep, nextStep, prevStep, resumeStep, type Step, saveStep } from './flow';
import { AppsStep, DreamStep, InstallStep, MeetStep, NotificationsStep, RemoteStep, YouStep } from './SetupSteps';

/** `/onboarding` (§5.3): first-run setup, resumable on this device. */
export function OnboardingView() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const status = useAuthStatus();
  const authed = !!status.data?.authenticated;
  const settings = useQuery({ ...settingsQuery, enabled: authed });
  const [step, setStep] = useState<Step | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);

  const resume = resumeStep(status.data, authed ? settings.data : undefined, loadSavedStep(), isStandalone());

  // Place the person once the box has answered; afterwards the flow drives itself.
  useEffect(() => {
    if (step === null && resume.kind === 'step') setStep(resume.step);
  }, [step, resume]);

  const go = useCallback((s: Step | null) => {
    if (!s) return;
    saveStep(s);
    setStep(s);
    window.scrollTo({ top: 0 });
  }, []);
  const next = useCallback(() => step && go(nextStep(step)), [step, go]);
  const back = step && prevStep(step) ? () => go(prevStep(step)) : null;

  const finish = async () => {
    const s = settings.data;
    setFinishing(true);
    setFinishError(null);
    try {
      const updated = await api.call('PUT /settings', { body: { onboarding_complete: true } });
      qc.setQueryData(qk.settings, updated);
      saveStep(null);
      try {
        const res = await api.call('POST /threads/:id/messages', {
          params: { id: 0 },
          body: { text: introPrompt(updated.user_name || s?.user_name || '', updated.assistant_name) },
        });
        await applySendResult(qc, 0, res);
      } catch (err) {
        // Onboarding is already complete on the box; proceed to Convo rather than stranding here.
        toast.error('Could not send the welcome message', { body: errorMessage(err) });
      }
      void qc.invalidateQueries({ queryKey: qk.threads });
      void navigate({ to: '/convo', replace: true });
    } catch (e) {
      setFinishError(errorMessage(e));
      setFinishing(false);
    }
  };

  if (resume.kind === 'login') return <Navigate to="/login" search={{ redirect: '/onboarding' }} replace />;
  if (resume.kind === 'done' && !finishing) return <Navigate to="/" replace />;

  const reduce = prefersReducedMotion();
  const body = (() => {
    switch (step) {
      case null:
        return status.isError || settings.isError ? (
          <p role="alert" className="text-[15px] text-stop">
            {errorMessage(status.error ?? settings.error)}
          </p>
        ) : (
          <div className="flex justify-center text-ink-3" role="status" aria-label="Loading">
            <Spinner size={22} />
          </div>
        );
      case 'welcome':
        return <WelcomeStep next={next} />;
      case 'passphrase':
        return <PassphraseStep next={next} back={back} onCodes={setCodes} />;
      case 'passkey':
        return <PasskeyStep next={next} />;
      case 'recovery':
        return <RecoveryStep next={next} codes={codes} onCodes={setCodes} />;
      case 'you':
        return <YouStep next={next} back={back} />;
      case 'apps':
        return <AppsStep next={next} back={back} />;
      case 'remote':
        return <RemoteStep next={next} back={back} />;
      case 'install':
        return <InstallStep next={next} back={back} />;
      case 'notifications':
        return <NotificationsStep next={next} back={back} />;
      case 'dream':
        return <DreamStep next={next} back={back} />;
      case 'meet':
        return <MeetStep back={back} onFinish={() => void finish()} finishing={finishing} error={finishError} />;
    }
  })();

  return (
    <div className="relative min-h-[var(--viewport-h)]" data-testid="onboarding">
      <GradientCanvas mood={finishing ? 'thinking' : 'idle'} />
      <main className="safe-x-page relative z-10 mx-auto flex min-h-[var(--viewport-h)] w-full max-w-[520px] flex-col justify-center pt-[max(2.5rem,env(safe-area-inset-top))] pb-[max(2.5rem,env(safe-area-inset-bottom))] [@media(max-height:680px)]:pt-[max(1.25rem,env(safe-area-inset-top))] [@media(max-height:680px)]:pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={step ?? 'loading'}
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, y: -8 }}
            transition={{ duration: reduce ? 0 : 0.14, ease: [0.22, 1, 0.36, 1] }}
          >
            {body}
          </motion.div>
        </AnimatePresence>
      </main>
    </div>
  );
}
