import type { RemoteStatus } from '@opentruffle/shared';
import { ArrowSquareOut, DownloadSimple } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button, buttonClass } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { Spinner } from '../../../components/ui/Spinner';
import { api } from '../../../lib/api';
import { useSettings } from '../../../lib/auth';
import { isHttpUrl } from '../../../lib/markdown';
import { qk } from '../../../lib/query';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { AirgapNote, Badge, CopyField, Loaded, Panel, Row, SectionHeader, Switch, type Tone } from '../ui';
import { QrCode } from './QrCode';

export const TAILSCALE_LABEL: Record<RemoteStatus['tailscale'], { label: string; tone: Tone }> = {
  // Missing, not broken: said plainly rather than as an error.
  not_installed: { label: 'Not installed', tone: 'muted' },
  needs_login: { label: 'Needs sign-in', tone: 'warn' },
  stopped: { label: 'Off', tone: 'muted' },
  running: { label: 'Connected', tone: 'go' },
};

/** Poll while Tailscale waits for the sign-in or is still bringing the address up. */
export function remotePollInterval(r: RemoteStatus | undefined): number | false {
  if (!r?.on) return false;
  if (r.tailscale === 'needs_login') return 2500;
  // Core brings a stopped node back up while the switch is on: watch it come back.
  if (r.tailscale === 'stopped') return 5000;
  if (r.tailscale === 'running' && !r.url) return 2500;
  return false;
}

export function isLoginServer(raw: string): boolean {
  if (!raw.trim()) return true;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export function useRemoteStatus() {
  return useQuery({
    queryKey: sk.remote,
    queryFn: ({ signal }) => api.call('GET /system/remote', { signal }),
    refetchInterval: (q) => (q.state.error ? false : remotePollInterval(q.state.data)),
  });
}

export function useSetRemote() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { on: boolean; login_server?: string }) => api.call('POST /system/remote', { body }),
    onSuccess: (next) => {
      qc.setQueryData(qk.remote, next);
      void qc.invalidateQueries({ queryKey: qk.settings });
    },
    onError: (e) => toast.error('Remote access not changed', { body: errorMessage(e) }),
  });
}

/**
 * Tailscale state and what to do next: sign in at the login URL, then open the ts.net address
 * on the phone (QR). Used by Settings → Remote and by onboarding.
 */
export function RemoteAccessBody({ r }: { r: RemoteStatus }) {
  if (r.tailscale === 'not_installed') {
    return (
      <p className="text-[14.5px] text-ink-2" data-testid="remote-unavailable">
        Tailscale is not installed on the box. Run the installer again or install Tailscale, then come back here.
      </p>
    );
  }
  if (!r.on) {
    return <p className="text-[14.5px] text-ink-2">Remote access is off. The box answers only on your home network.</p>;
  }
  if (r.tailscale === 'needs_login' || (r.login_url && !r.url)) {
    const safeLoginUrl = r.login_url && isHttpUrl(r.login_url) ? r.login_url.trim() : null;
    return (
      <div className="flex flex-col gap-3" data-testid="remote-login">
        <p className="text-[14.5px] text-ink-2">
          Sign in to Tailscale to add the box to your private network. This page moves on when you are done.
        </p>
        {safeLoginUrl ? (
          <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
            <a href={safeLoginUrl} target="_blank" rel="noopener noreferrer" className={buttonClass('primary')}>
              <ArrowSquareOut size={16} /> Sign in to Tailscale
            </a>
            <span className="text-[13px] text-ink-3">or scan this on your phone:</span>
            <QrCode value={safeLoginUrl} size={132} label="Tailscale sign-in link" />
          </div>
        ) : r.login_url ? (
          <p className="text-[13.5px] text-stop" role="alert">
            The sign-in link returned by Tailscale is not a valid web address.
          </p>
        ) : (
          <p className="flex items-center gap-2 text-[13.5px] text-ink-3" role="status">
            <Spinner size={14} /> Getting a sign-in link…
          </p>
        )}
      </div>
    );
  }
  if (r.tailscale === 'running' && r.url) {
    return (
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-5" data-testid="remote-ready">
        <QrCode value={r.url} size={168} label="Remote address" />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <p className="text-[14.5px] text-ink-2">
            Open this address on your phone (with Tailscale on) to reach the box from anywhere.
          </p>
          <CopyField value={r.url} label="Remote address" />
        </div>
      </div>
    );
  }
  return (
    <p className="flex items-center gap-2 text-[14px] text-ink-3" role="status">
      <Spinner size={14} /> Starting Tailscale…
    </p>
  );
}

function TailscalePanel({ r, loginServer, airgap }: { r: RemoteStatus; loginServer: string | null; airgap: boolean }) {
  const set = useSetRemote();
  const [server, setServer] = useState(loginServer ?? '');
  useEffect(() => setServer(loginServer ?? ''), [loginServer]);
  const serverOk = isLoginServer(server);
  const notInstalled = r.tailscale === 'not_installed';
  const status = TAILSCALE_LABEL[r.tailscale];
  const body = (on: boolean) => ({ on, ...(server.trim() && serverOk ? { login_server: server.trim() } : {}) });
  return (
    <Panel title="Tailscale" actions={<Badge tone={status.tone}>{status.label}</Badge>} testId="remote">
      <Row
        label="Remote access"
        hint={
          airgap
            ? 'Off while air-gap is on.'
            : 'Reach the box from anywhere through your own private Tailscale network.'
        }
      >
        <Switch
          checked={r.on && !airgap && !notInstalled}
          disabled={airgap || notInstalled || set.isPending || !serverOk}
          onChange={(on) => set.mutate(body(on))}
          label="Remote access"
        />
      </Row>
      <div className="mt-3">
        {airgap ? (
          <AirgapNote>
            Air-gap mode has taken Tailscale down. Remote access comes back when air-gap is turned off.
          </AirgapNote>
        ) : (
          <RemoteAccessBody r={r} />
        )}
      </div>
      <details className="mt-4 text-[14px]">
        <summary className="cursor-pointer text-ink-2">Use your own control server (Headscale)</summary>
        <form
          className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!serverOk || airgap || notInstalled) return;
            set.mutate(body(true), { onSuccess: () => toast.success('Control server saved') });
          }}
        >
          <TextField
            label="Login server"
            value={server}
            onChange={(e) => setServer(e.target.value)}
            placeholder="https://headscale.example.com"
            error={serverOk ? null : 'Use a full https:// address.'}
            className="min-w-0 flex-1 basis-64"
            autoComplete="off"
            spellCheck={false}
            disabled={airgap || notInstalled}
          />
          <Button
            type="submit"
            size="sm"
            disabled={airgap || notInstalled || !serverOk || server.trim() === (loginServer ?? '')}
            loading={set.isPending}
          >
            Save and connect
          </Button>
        </form>
      </details>
    </Panel>
  );
}

function LanPanel({ r }: { r: RemoteStatus }) {
  return (
    <Panel
      title="Home network"
      description="On the same Wi-Fi the box answers at its local address. Install its certificate once so browsers trust it."
      testId="lan"
    >
      {r.lan_url ? (
        <div className="flex flex-col gap-3">
          <CopyField value={r.lan_url} label="Local address" />
          <div>
            <a
              href={api.url('/system/lan/ca.crt')}
              download="opentruffle-ca.crt"
              className={buttonClass('quiet', 'sm')}
            >
              <DownloadSimple size={14} /> Download certificate
            </a>
          </div>
          <p className="text-[13px] text-ink-3">
            On iPhone: open the file, then Settings → General → VPN &amp; Device Management to install it, and turn it
            on under About → Certificate Trust Settings.
          </p>
          {r.lan_ca_sha256 ? (
            <div data-testid="lan-ca-fingerprint">
              <CopyField value={r.lan_ca_sha256} label="Certificate fingerprint (SHA-256)" />
              <p className="mt-1 text-[13px] text-ink-3">
                Compare it with what a new device shows before trusting the certificate (
                <code className="font-mono text-[12px]">ot connect --ca-fingerprint</code>).
              </p>
            </div>
          ) : null}
        </div>
      ) : (
        <p className="text-[14px] text-ink-3">The local address is not available yet.</p>
      )}
    </Panel>
  );
}

/** Settings → Remote (§2.7, §5.3): Tailscale, Headscale login server, LAN URL and CA download. */
export function RemoteSection() {
  const remote = useRemoteStatus();
  const settings = useSettings();
  return (
    <div>
      <SectionHeader
        title="Remote access"
        description="Nothing is exposed to the internet. Remote access only works for your own devices."
      />
      <Loaded query={remote} label="Checking remote access">
        {(r) => (
          <>
            <TailscalePanel
              r={r}
              loginServer={settings.data?.remote.login_server ?? null}
              airgap={settings.data?.airgap ?? false}
            />
            <LanPanel r={r} />
          </>
        )}
      </Loaded>
    </div>
  );
}
