import { type ErrorComponentProps, Link, useLocation, useRouter } from '@tanstack/react-router';
import { Button, buttonClass } from '../components/ui/Button';
import { OrbMark } from '../components/ui/OrbMark';
import { GradientCanvas } from './GradientCanvas';

function Frame({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  return (
    <div className="relative min-h-[var(--viewport-h)]">
      <GradientCanvas mood="idle" />
      <main className="safe-x-page relative z-10 mx-auto flex min-h-[var(--viewport-h)] max-w-md flex-col items-start justify-center gap-4 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))]">
        <OrbMark size={44} />
        <h1 className="font-serif text-[34px] leading-[1.1] tracking-[-0.015em] text-ink">{title}</h1>
        <p className="max-w-full text-[15.5px] text-ink-2 [overflow-wrap:anywhere]">{body}</p>
        <div className="mt-2 flex flex-wrap gap-2">{children}</div>
      </main>
    </div>
  );
}

export function NotFound() {
  const loc = useLocation();
  return (
    <Frame
      title="Nothing lives here"
      body={`There is no screen at ${loc.pathname}. Check the address, or go back to Convo.`}
    >
      <Link to="/convo" className={buttonClass('primary')}>
        Open Convo
      </Link>
    </Frame>
  );
}

export function RouteError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const message = error instanceof Error ? error.message : 'An unexpected error stopped this screen.';
  return (
    <Frame title="This screen hit a problem" body={message}>
      <Button
        variant="primary"
        onClick={() => {
          reset();
          void router.invalidate();
        }}
      >
        Try again
      </Button>
      <Link to="/convo" className={buttonClass('quiet')}>
        Open Convo
      </Link>
    </Frame>
  );
}
