import type { AmbientState, Settings } from '@opentruffle/shared';
import { Lightbulb } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { cx } from '../../../components/ui/cx';
import { TextField } from '../../../components/ui/Field';
import { api } from '../../../lib/api';
import { useSettings } from '../../../lib/auth';
import { errorMessage, toast } from '../../../lib/toast';
import { merge, usePatchSettings } from '../data';
import { describeWindow } from '../notifications/quiet';
import { SecretField } from '../secrets';
import { Loaded, Panel, Row, SectionHeader, Segmented, Switch, TimeInput } from '../ui';

/**
 * The light themes the ambient module ships (§1.7 O7), with their idle / thinking / attention /
 * dreaming colours for the swatches. Names must match the box's theme table.
 */
export const AMBIENT_THEMES: readonly { name: string; label: string; colors: [string, string, string, string] }[] = [
  { name: 'default', label: 'Glow', colors: ['#7c3aed', '#d946ef', '#ff781e', '#4314a0'] },
  { name: 'tron', label: 'Tron', colors: ['#00c8ff', '#00e6ff', '#ff6400', '#003c78'] },
  { name: 'warm', label: 'Warm', colors: ['#ff963c', '#ffb45a', '#ff3c14', '#78280a'] },
  { name: 'calm', label: 'Calm', colors: ['#ffecd2', '#ffecd2', '#ffc478', '#ffecd2'] },
  { name: 'rainbow', label: 'Rainbow', colors: ['#ff0080', '#ffd000', '#00d0ff', '#5000a0'] },
];

const STATES: readonly { value: Exclude<AmbientState, 'off'>; label: string }[] = [
  { value: 'idle', label: 'Idle' },
  { value: 'thinking', label: 'Thinking' },
  { value: 'attention', label: 'Needs you' },
  { value: 'dreaming', label: 'Dreaming' },
];

/** How long a preview shows before the lights return to the live state. */
export const PREVIEW_MS = 8000;

export function isWledUrl(raw: string): boolean {
  if (!raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isEntityId(raw: string): boolean {
  return /^light\.[a-z0-9_]+$/.test(raw.trim());
}

function usePreview() {
  return useMutation({
    mutationFn: (v: { state?: AmbientState; theme?: string }) =>
      api.call('POST /ambient', { body: { ...v, until: Date.now() + PREVIEW_MS } }),
    onError: (e) => toast.error('The lights did not respond', { body: errorMessage(e) }),
  });
}

function LightPanel({ s }: { s: Settings }) {
  const patch = usePatchSettings();
  const a = s.ambient;
  const [wled, setWled] = useState(a.wled_url ?? '');
  const [entity, setEntity] = useState(a.ha_entity_id ?? '');
  useEffect(() => {
    setWled(a.wled_url ?? '');
    setEntity(a.ha_entity_id ?? '');
  }, [a.wled_url, a.ha_entity_id]);
  const wledError =
    a.provider === 'wled' && wled.trim() && !isWledUrl(wled)
      ? 'Use the controller’s address, like http://192.168.1.40'
      : null;
  const entityError =
    a.provider === 'homeassistant' && entity.trim() && !isEntityId(entity)
      ? 'Use a light entity id, like light.desk_strip'
      : null;
  const dirty =
    a.provider === 'wled'
      ? wled.trim() !== (a.wled_url ?? '')
      : a.provider === 'homeassistant'
        ? entity.trim() !== (a.ha_entity_id ?? '')
        : false;
  return (
    <Panel title="Light" description="Which light shows what it is doing." testId="ambient-light">
      <div className="mb-3">
        <Segmented
          label="Light provider"
          value={a.provider}
          options={[
            { value: 'none', label: 'None' },
            { value: 'wled', label: 'WLED' },
            { value: 'homeassistant', label: 'Home Assistant' },
          ]}
          onChange={(provider) => patch.mutate(merge(s, 'ambient', { provider }))}
        />
      </div>
      {a.provider !== 'none' ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (a.provider === 'wled') {
              if (!isWledUrl(wled)) return;
              patch.mutate(merge(s, 'ambient', { wled_url: wled.trim() }), {
                onSuccess: () => toast.success('Light saved'),
              });
            } else {
              if (!isEntityId(entity)) return;
              patch.mutate(merge(s, 'ambient', { ha_entity_id: entity.trim() }), {
                onSuccess: () => toast.success('Light saved'),
              });
            }
          }}
        >
          {a.provider === 'wled' ? (
            <TextField
              label="WLED address"
              value={wled}
              onChange={(e) => setWled(e.target.value)}
              placeholder="http://192.168.1.40"
              error={wledError}
              className="min-w-0 flex-1 basis-64"
              autoComplete="off"
              spellCheck={false}
            />
          ) : (
            <TextField
              label="Home Assistant light"
              value={entity}
              onChange={(e) => setEntity(e.target.value)}
              placeholder="light.desk_strip"
              error={entityError}
              hint="Uses the Home Assistant address and token below, or the Home Assistant app connected under Apps."
              className="min-w-0 flex-1 basis-64"
              autoComplete="off"
              spellCheck={false}
            />
          )}
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={!dirty || !!wledError || !!entityError}
            loading={patch.isPending}
          >
            Save
          </Button>
        </form>
      ) : (
        <p className="text-[14px] text-ink-3">No light is connected.</p>
      )}
      {a.provider === 'homeassistant' ? (
        <div className="mt-4 flex flex-col gap-3 border-t border-line pt-4" data-testid="ambient-ha-credentials">
          <SecretField
            vaultKey="ambient.homeassistant.url"
            label="Home Assistant address"
            what="The light"
            secret={false}
            placeholder="http://homeassistant.local:8123"
            testId="secret-ha-url"
          />
          <SecretField
            vaultKey="ambient.homeassistant.token"
            label="Long-lived access token"
            what="The light"
            hint="Create one in Home Assistant under your profile → Security."
            testId="secret-ha-token"
          />
        </div>
      ) : null}
    </Panel>
  );
}

function ThemePanel({ s }: { s: Settings }) {
  const patch = usePatchSettings();
  const preview = usePreview();
  const a = s.ambient;
  const off = a.provider === 'none';
  return (
    <Panel
      title="Theme"
      description="Colours for each state. Tap a state to preview it for a few seconds."
      testId="ambient-theme"
    >
      <div role="radiogroup" aria-label="Light theme" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {AMBIENT_THEMES.map((t) => {
          const on = a.theme === t.name;
          return (
            // biome-ignore lint/a11y/useSemanticElements: a swatch card acting as a radio
            <button
              key={t.name}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={off}
              onClick={() => {
                patch.mutate(merge(s, 'ambient', { theme: t.name }));
                preview.mutate({ theme: t.name, state: 'thinking' });
              }}
              className={cx(
                'flex flex-col items-start gap-2 rounded-[18px] border px-3 py-2.5 text-left transition-colors disabled:opacity-50',
                on ? 'border-accent bg-accent-soft' : 'border-line hover:border-line-strong',
              )}
            >
              <span className="flex gap-1" aria-hidden="true">
                {t.colors.map((c, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed four swatches per theme
                  <span key={i} className="size-4 rounded-full ring-1 ring-line" style={{ background: c }} />
                ))}
              </span>
              <span className="text-[14px] font-medium text-ink">{t.label}</span>
            </button>
          );
        })}
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <span className="text-[13px] text-ink-3">Preview:</span>
        {STATES.map((st) => (
          <Button
            key={st.value}
            size="sm"
            icon={<Lightbulb size={14} />}
            disabled={off}
            loading={preview.isPending && preview.variables?.state === st.value && !preview.variables.theme}
            onClick={() => preview.mutate({ state: st.value })}
          >
            {st.label}
          </Button>
        ))}
      </div>
    </Panel>
  );
}

function DimPanel({ s }: { s: Settings }) {
  const patch = usePatchSettings();
  const dim = s.ambient.dim;
  const set = (p: Partial<Settings['ambient']['dim']>) => patch.mutate(merge(s, 'ambient', { dim: { ...dim, ...p } }));
  const length = describeWindow(dim.from, dim.to);
  return (
    <Panel title="Dim at night" testId="ambient-dim">
      <Row
        label="Dim the light"
        hint={dim.enabled && length ? `${dim.from}–${dim.to} · ${length}` : 'Lower brightness in the evening.'}
      >
        <Switch
          checked={dim.enabled}
          onChange={(enabled) => set({ enabled })}
          label="Dim the light"
          disabled={s.ambient.provider === 'none'}
        />
      </Row>
      <Row label="From and to">
        <TimeInput
          label="Dim from"
          value={dim.from}
          disabled={!dim.enabled}
          onChange={(from) => from && set({ from })}
        />
        <span className="text-ink-3">to</span>
        <TimeInput label="Dim until" value={dim.to} disabled={!dim.enabled} onChange={(to) => to && set({ to })} />
      </Row>
    </Panel>
  );
}

/** Settings → Ambient (§1.7 O7, §5.3): a WLED or Home Assistant light that shows its state. */
export function AmbientSection() {
  const settings = useSettings();
  return (
    <div>
      <SectionHeader
        title="Ambient light"
        description="A glance tells you whether it is idle, thinking, needs you or is dreaming."
      />
      <Loaded query={settings}>
        {(s) => (
          <>
            <LightPanel s={s} />
            <ThemePanel s={s} />
            <DimPanel s={s} />
          </>
        )}
      </Loaded>
    </div>
  );
}
