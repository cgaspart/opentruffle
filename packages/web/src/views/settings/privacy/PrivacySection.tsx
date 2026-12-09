import type { AirgapVerify, ExportResult, SecretKey, Settings } from '@opentruffle/shared';
import { ArrowClockwise, CheckCircle, DownloadSimple, Key, ShieldCheck, WarningCircle } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { Button, buttonClass } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { api } from '../../../lib/api';
import { useSettings } from '../../../lib/auth';
import { qk } from '../../../lib/query';
import { errorMessage, toast } from '../../../lib/toast';
import { merge, sk, usePatchSettings } from '../data';
import { useRemoteStatus } from '../remote/RemoteSection';
import { SecretField, useSecretIsSet } from '../secrets';
import { formatBytesShort } from '../system/format';
import { Badge, ConfirmDialog, Loaded, Panel, Row, SectionHeader, Segmented, Select, Switch } from '../ui';

/** Readable names for the features air-gap turns off (`AirgapVerify.disabled_features`). */
const FEATURE_LABEL: Record<string, string> = {
  web_search: 'Web search',
  web_fetch: 'Web pages',
  frontier: 'Frontier models',
  app_store: 'App catalog',
  update_check: 'Update checks',
  remote_mcp: 'Remote MCP apps',
  remote: 'Remote access',
  tailscale: 'Remote access',
};
export function featureLabel(f: string): string {
  return FEATURE_LABEL[f] ?? f.replace(/[_.-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

/** All checks a person can rely on: rules loaded and the test connection was blocked. */
export function airgapHolds(v: AirgapVerify): boolean {
  return v.on && v.nft_loaded && v.test_connect.blocked;
}

/**
 * Whether this page was opened through the box's remote address. Air-gap takes that address down,
 * so turning it on from there cuts the person off until they are back on the home network.
 */
export function reachedRemotely(remoteUrl: string | null | undefined, pageHost: string): boolean {
  if (!remoteUrl || !pageHost) return false;
  try {
    return new URL(remoteUrl).host.toLowerCase() === pageHost.toLowerCase();
  } catch {
    return false;
  }
}

function Check({ good, children }: { good: boolean; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2 text-[14px]">
      {good ? (
        <CheckCircle size={18} weight="fill" className="mt-0.5 shrink-0 text-go" />
      ) : (
        <WarningCircle size={18} weight="fill" className="mt-0.5 shrink-0 text-stop" />
      )}
      <span className="text-ink">{children}</span>
    </li>
  );
}

function VerifyPanel({ v, refreshing, onRefresh }: { v: AirgapVerify; refreshing: boolean; onRefresh: () => void }) {
  const ok = airgapHolds(v);
  return (
    <div className="mt-3 rounded-[18px] border border-line px-3.5 py-3" data-testid="airgap-verify">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[14.5px] font-medium text-ink">{ok ? 'Verified offline' : 'Not fully offline'}</span>
        <Button size="sm" variant="ghost" icon={<ArrowClockwise size={14} />} loading={refreshing} onClick={onRefresh}>
          Check again
        </Button>
      </div>
      <ul className="flex flex-col gap-1.5">
        <Check good={v.nft_loaded}>
          {v.nft_loaded ? 'Firewall rules are loaded' : 'Firewall rules are not loaded'}
        </Check>
        <Check good={v.test_connect.blocked}>
          Test connection to {v.test_connect.target} {v.test_connect.blocked ? 'was blocked' : 'got through'}
          {v.test_connect.detail ? <span className="text-ink-3"> ({v.test_connect.detail})</span> : null}
        </Check>
        <li className="text-[13px] text-ink-3">
          Dropped so far: {v.drop_packets.toLocaleString()} packets, {formatBytesShort(v.drop_bytes)}
        </li>
      </ul>
      {v.disabled_features.length ? (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {[...new Set(v.disabled_features.map(featureLabel))].map((f) => (
            <Badge key={f}>{f} off</Badge>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function AirgapPanel({ s }: { s: Settings }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState<boolean | null>(null);
  const remote = useRemoteStatus();
  const viaRemote = reachedRemotely(remote.data?.url, typeof window === 'undefined' ? '' : window.location.host);
  const verify = useQuery({
    queryKey: sk.airgap,
    queryFn: ({ signal }) => api.call('GET /system/airgap/verify', { signal }),
    enabled: s.airgap,
  });
  const toggle = useMutation({
    mutationFn: (on: boolean) => api.call('POST /system/airgap', { body: { on } }),
    onSuccess: (v) => {
      qc.setQueryData(sk.airgap, v);
      qc.setQueryData<Settings>(qk.settings, (cur) => (cur ? { ...cur, airgap: v.on } : cur));
      void qc.invalidateQueries({ queryKey: qk.settings });
      void qc.invalidateQueries({ queryKey: sk.remote });
      void qc.invalidateQueries({ queryKey: sk.systemStatus });
      setConfirm(null);
      if (v.on) {
        if (airgapHolds(v))
          toast.success('The box is offline', { body: 'Verified: outgoing connections are blocked.' });
        else toast.error('Air-gap is on but not verified', { body: 'See the checks under Privacy.' });
      } else {
        toast.success('The box is back online');
      }
    },
    onError: (e) => toast.error('Air-gap not changed', { body: errorMessage(e) }),
  });
  return (
    <Panel
      title="Air-gap"
      description="Block every outgoing connection at the firewall. Everything local keeps working."
      actions={s.airgap ? <Badge tone="accent">On</Badge> : null}
      testId="airgap"
    >
      <Row
        label="Air-gap mode"
        hint="Turns off web search, frontier models, the app catalog, update checks, remote access and cloud apps."
      >
        <Switch checked={s.airgap} onChange={(on) => setConfirm(on)} label="Air-gap mode" disabled={toggle.isPending} />
      </Row>
      {s.airgap ? (
        <Loaded query={verify} label="Verifying">
          {(v) => <VerifyPanel v={v} refreshing={verify.isFetching} onRefresh={() => void verify.refetch()} />}
        </Loaded>
      ) : null}
      <ConfirmDialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={confirm ? 'Take the box offline?' : 'Go back online?'}
        body={
          confirm ? (
            <>
              <p>
                Remote access stops, so you can reach the box only on your home network. Apps that need the internet
                pause until you turn this off.
              </p>
              {viaRemote ? (
                <p className="mt-2 font-medium text-stop" data-testid="airgap-lockout">
                  You are connected through remote access right now. This page stops working the moment the box goes
                  offline, and you can only turn air-gap off again from your home network.
                </p>
              ) : null}
            </>
          ) : (
            'Web search, apps, remote access and update checks can connect again.'
          )
        }
        confirmLabel={confirm ? 'Go offline' : 'Go online'}
        tone={confirm && viaRemote ? 'stop' : 'primary'}
        busy={toggle.isPending}
        onConfirm={() => confirm !== null && toggle.mutate(confirm)}
      />
    </Panel>
  );
}

const PROVIDERS = [
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'openai', label: 'OpenAI' },
] as const;
const PROVIDER_LABEL = { anthropic: 'Anthropic', openai: 'OpenAI' } as const;

/**
 * Vault entries the box reads the provider keys from (inference/frontier.ts, connectors/web): the
 * shared `SecretKey`s, written with `PUT /secrets/:key` and listed (set or not, never the value)
 * by `GET /secrets`.
 */
export const FRONTIER_VAULT_KEY = {
  anthropic: 'frontier.anthropic.api_key',
  openai: 'frontier.openai.api_key',
} as const satisfies Record<string, SecretKey>;
export const SEARCH_VAULT_KEY = { brave: 'brave_api_key', exa: 'exa_api_key' } as const satisfies Record<
  string,
  SecretKey
>;

/** An API key the box keeps in its vault: what needs it, and the field to set, replace or remove it. */
function VaultKeyNote({
  what,
  vaultKey,
  without,
  testId,
}: {
  what: string;
  vaultKey: SecretKey;
  without: string;
  testId: string;
}) {
  const isSet = useSecretIsSet(vaultKey);
  return (
    <div
      className="flex flex-col gap-2 rounded-[16px] bg-[color-mix(in_oklab,var(--amber)_16%,transparent)] px-3 py-2.5 text-[13.5px] text-ink"
      data-testid={testId}
      data-set={isSet}
    >
      <div className="flex items-start gap-2">
        <Key
          size={17}
          weight="duotone"
          className="mt-0.5 shrink-0 text-[color-mix(in_oklab,var(--amber)_60%,var(--ink))]"
        />
        <p>
          {isSet ? (
            <>
              {what} uses the API key stored in the box’s credential vault as{' '}
              <code className="font-mono text-[12.5px]">{vaultKey}</code>.
            </>
          ) : (
            <>
              {what} needs an API key, stored in the box’s credential vault as{' '}
              <code className="font-mono text-[12.5px]">{vaultKey}</code>. Until then, {without}.
            </>
          )}
        </p>
      </div>
      <SecretField vaultKey={vaultKey} label="API key" what={what} />
    </div>
  );
}

function FrontierPanel({ s }: { s: Settings }) {
  const patch = usePatchSettings();
  const f = s.frontier;
  const providerId = useId();
  const modelHintId = useId();
  const [model, setModel] = useState(f.model ?? '');
  useEffect(() => setModel(f.model ?? ''), [f.model]);
  const blocked = s.airgap;
  return (
    <Panel
      title="Frontier models"
      description="Let it hand a hard question to a cloud model. Only what that question needs is sent."
      testId="frontier"
    >
      <Row label="Allow frontier models" hint={blocked ? 'Unavailable while air-gap is on.' : 'Off by default.'}>
        <Switch
          checked={f.enabled && !blocked}
          disabled={blocked}
          onChange={(enabled) =>
            patch.mutate(
              merge(s, 'frontier', enabled && !f.provider ? { enabled, provider: 'anthropic' } : { enabled }),
            )
          }
          label="Allow frontier models"
        />
      </Row>
      {f.enabled && !blocked ? (
        <>
          <Row label="Provider" htmlFor={providerId}>
            <Select
              id={providerId}
              value={f.provider ?? 'anthropic'}
              options={PROVIDERS}
              onChange={(e) =>
                patch.mutate(merge(s, 'frontier', { provider: e.target.value as 'anthropic' | 'openai', model: null }))
              }
            />
          </Row>
          <form
            className="flex flex-col gap-1.5 border-t border-line py-3"
            onSubmit={(e) => {
              e.preventDefault();
              patch.mutate(merge(s, 'frontier', { model: model.trim() || null }), {
                onSuccess: () => toast.success('Model saved'),
              });
            }}
          >
            {/* The button lines up with the field; the hint goes under both. */}
            <div className="flex flex-wrap items-end gap-2">
              <TextField
                label="Model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="Provider default"
                aria-describedby={modelHintId}
                className="min-w-0 flex-1 basis-56"
                autoComplete="off"
                spellCheck={false}
              />
              <div className="flex h-12 items-center">
                <Button type="submit" disabled={model.trim() === (f.model ?? '')} loading={patch.isPending}>
                  Save
                </Button>
              </div>
            </div>
            <p id={modelHintId} className="text-[13px] text-ink-3">
              Leave empty for the provider’s recommended model.
            </p>
          </form>
          <Row
            label="Ask before each use"
            hint={
              f.approval === 'per_use'
                ? 'It asks you each time, before anything is sent.'
                : 'It follows your permission settings instead of asking each time.'
            }
          >
            <Segmented
              label="Frontier approval"
              value={f.approval}
              options={[
                { value: 'per_use', label: 'Every time' },
                { value: 'policy', label: 'By policy' },
              ]}
              onChange={(approval) => patch.mutate(merge(s, 'frontier', { approval }))}
            />
          </Row>
          <VaultKeyNote
            testId="frontier-key"
            what={`Handing off to ${PROVIDER_LABEL[f.provider ?? 'anthropic']}`}
            vaultKey={FRONTIER_VAULT_KEY[f.provider ?? 'anthropic']}
            without="every handoff fails with a missing-key error"
          />
        </>
      ) : null}
    </Panel>
  );
}

function WebPanel({ s }: { s: Settings }) {
  const patch = usePatchSettings();
  const id = useId();
  return (
    <Panel title="Internet" testId="web">
      <Row
        label="Web search"
        htmlFor={id}
        hint={
          s.airgap
            ? 'Off while air-gap is on.'
            : s.web_search.provider === 'searxng'
              ? 'SearXNG runs on the box and asks many engines at once.'
              : `Searches are sent to ${s.web_search.provider === 'brave' ? 'Brave Search' : 'Exa'} with your API key.`
        }
      >
        <Select
          id={id}
          value={s.web_search.provider}
          disabled={s.airgap}
          options={[
            { value: 'searxng', label: 'SearXNG (on the box)' },
            { value: 'brave', label: 'Brave Search' },
            { value: 'exa', label: 'Exa' },
          ]}
          onChange={(e) =>
            patch.mutate(merge(s, 'web_search', { provider: e.target.value as Settings['web_search']['provider'] }))
          }
        />
      </Row>
      {!s.airgap && s.web_search.provider !== 'searxng' ? (
        <div className="pb-3">
          <VaultKeyNote
            testId="web-search-key"
            what={s.web_search.provider === 'brave' ? 'Brave Search' : 'Exa'}
            vaultKey={SEARCH_VAULT_KEY[s.web_search.provider]}
            without="searches fall back to SearXNG on the box"
          />
        </div>
      ) : null}
      <Row label="Check for updates" hint="Once a day, ask GitHub whether a new release exists. Nothing else is sent.">
        <Switch
          checked={s.update_check && !s.airgap}
          disabled={s.airgap}
          onChange={(update_check) => patch.mutate({ update_check })}
          label="Check for updates"
        />
      </Row>
    </Panel>
  );
}

function ExportPanel() {
  const [result, setResult] = useState<ExportResult | null>(null);
  const run = useMutation({
    mutationFn: () => api.call('POST /system/export'),
    onSuccess: (r) => {
      setResult(r);
      toast.success('Your export is ready');
    },
    onError: (e) => toast.error('Export failed', { body: errorMessage(e) }),
  });
  return (
    <Panel
      title="Your data"
      description="Everything it knows about you: conversations, memories, profile, schedules and settings."
      testId="export"
    >
      <div className="flex flex-col items-start gap-3">
        <Button icon={<ShieldCheck size={16} />} loading={run.isPending} onClick={() => run.mutate()}>
          Export my data
        </Button>
        {result ? (
          <div className="flex flex-col gap-1.5 text-[13.5px] text-ink-2" data-testid="export-result">
            <span>
              {formatBytesShort(result.bytes)} · saved on the box at{' '}
              <code className="font-mono text-[12.5px]">{result.path}</code>
            </span>
            {result.download_url ? (
              <a href={api.url(result.download_url)} download className={buttonClass('primary', 'sm', 'self-start')}>
                <DownloadSimple size={14} /> Download
              </a>
            ) : null}
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

/** Settings → Privacy (§6.3, §5.3): air-gap and its verification, frontier, web, export. */
export function PrivacySection() {
  const settings = useSettings();
  return (
    <div>
      <SectionHeader
        title="Privacy"
        description="No telemetry, ever. These are the only ways anything leaves the box."
      />
      <Loaded query={settings}>
        {(s) => (
          <>
            <AirgapPanel s={s} />
            <FrontierPanel s={s} />
            <WebPanel s={s} />
          </>
        )}
      </Loaded>
      <ExportPanel />
    </div>
  );
}
