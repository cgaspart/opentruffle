import type { App, Connection, GlobalPermission, GlobalPermissionSetting, PermissionLevel } from '@opentruffle/shared';
import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { cx } from '../../../components/ui/cx';
import { api } from '../../../lib/api';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { Badge, EmptyState, inputClass, Loaded, Panel, SectionHeader, Select } from '../ui';
import { AppGlyph, useApps, useGlobalPermission } from './AppsSection';
import { permissionOptions, useUpdateConnection } from './ConnectionEditor';
import {
  effectivePermission,
  GLOBAL_PERMISSIONS,
  PERMISSION_LABEL,
  parseUsd,
  STATUS_LABEL,
  statusTone,
} from './permissions';
import { ServerTasksPanel } from './ServerTasksPanel';

function useSaveGlobal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: GlobalPermissionSetting) => api.call('PUT /permissions/global', { body }),
    onMutate: (body) => {
      // Synchronously, so the controlled radio never flips back for a frame.
      const prev = qc.getQueryData<GlobalPermissionSetting>(sk.globalPermission);
      qc.setQueryData(sk.globalPermission, body);
      void qc.cancelQueries({ queryKey: sk.globalPermission }, { revert: false });
      return { prev };
    },
    onError: (e, _b, ctx) => {
      if (ctx?.prev) qc.setQueryData(sk.globalPermission, ctx.prev);
      toast.error('Permission not changed', { body: errorMessage(e) });
    },
    onSuccess: (next) => qc.setQueryData(sk.globalPermission, next),
  });
}

function DefaultPanel({ setting }: { setting: { permission: GlobalPermission; auto_pay_under_usd: number | null } }) {
  const save = useSaveGlobal();
  const name = useId();
  return (
    <Panel
      title="Default for every account"
      description="Accounts set to “Use default” follow this. You can still choose per account."
      testId="global-permission"
    >
      <div role="radiogroup" aria-label="Default permission" className="grid gap-2 sm:grid-cols-3">
        {GLOBAL_PERMISSIONS.map((p) => {
          const on = setting.permission === p.value;
          return (
            <label
              key={p.value}
              className={cx(
                'flex cursor-pointer flex-col gap-1 rounded-[18px] border px-3.5 py-3 transition-colors',
                on ? 'border-accent bg-accent-soft' : 'border-line hover:border-line-strong',
              )}
            >
              <span className="flex items-center gap-2">
                <input
                  type="radio"
                  name={name}
                  value={p.value}
                  checked={on}
                  onChange={() => save.mutate({ ...setting, permission: p.value })}
                  className="size-4 accent-[var(--accent)]"
                />
                <span className="text-[14.5px] font-medium text-ink">{p.label}</span>
              </span>
              <span className="text-[13px] text-ink-3">{p.hint}</span>
            </label>
          );
        })}
      </div>
    </Panel>
  );
}

function AutoPayPanel({ setting }: { setting: { permission: GlobalPermission; auto_pay_under_usd: number | null } }) {
  const save = useSaveGlobal();
  const id = useId();
  const current = setting.auto_pay_under_usd;
  const [raw, setRaw] = useState(current === null ? '' : String(current));
  useEffect(() => setRaw(current === null ? '' : String(current)), [current]);
  const parsed = parseUsd(raw);
  const invalid = parsed === 'invalid';
  const dirty = !invalid && parsed !== current;
  return (
    <Panel
      title="Payments"
      description="Anything that spends money asks you first. Allow small amounts on accounts that may read and write."
      testId="auto-pay"
    >
      <form
        className="flex flex-col gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (invalid) return;
          save.mutate(
            { ...setting, auto_pay_under_usd: parsed },
            {
              onSuccess: (r) =>
                toast.success(
                  r.auto_pay_under_usd === null || r.auto_pay_under_usd === undefined
                    ? 'Every payment will ask first'
                    : `Payments under $${r.auto_pay_under_usd} go through without asking`,
                ),
            },
          );
        }}
      >
        <label htmlFor={id} className="text-[13px] font-medium text-ink-2">
          Pay without asking when under (USD)
        </label>
        {/* The field and its button share a row; the label and the error sit above and below. */}
        <div className="flex flex-wrap items-center gap-2">
          <input
            id={id}
            inputMode="decimal"
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            placeholder="Always ask"
            aria-invalid={invalid || undefined}
            className={inputClass(cx('w-44 tabular-nums', invalid && 'border-stop'))}
          />
          <Button type="submit" variant="primary" disabled={!dirty} loading={save.isPending}>
            Save
          </Button>
        </div>
        {invalid ? (
          <p className="text-[13px] text-stop" role="alert">
            Use an amount like 20 or 12.50, or leave it empty.
          </p>
        ) : null}
      </form>
    </Panel>
  );
}

function MatrixRow({ app, c, global }: { app: App; c: Connection; global: GlobalPermission }) {
  const update = useUpdateConnection();
  const id = useId();
  const eff = effectivePermission(c.permission, global);
  return (
    // The account and its choice side by side; on a phone the choice goes under the name, where
    // there is room to read it.
    <li
      className="flex flex-col gap-2 border-line py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3 [&+&]:border-t"
      data-testid="permission-row"
      data-connection-id={c.id}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <AppGlyph name={app.name} icon={app.manifest.icon} />
        <div className="min-w-0">
          <label htmlFor={id} className="block truncate text-[14.5px] font-medium text-ink">
            {app.name} · {c.label}
          </label>
          <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] text-ink-3">
            {c.status !== 'ok' ? <Badge tone={statusTone(c.status)}>{STATUS_LABEL[c.status]}</Badge> : null}
            {c.permission === 'default' ? <span>Now: {PERMISSION_LABEL[eff]}</span> : null}
            {eff !== 'read_only' && c.allow_proactive_writes ? <span>Acts on its own</span> : null}
          </div>
        </div>
      </div>
      <Select
        id={id}
        value={c.permission}
        options={permissionOptions(global)}
        onChange={(e) => update.mutate({ connection: c, patch: { permission: e.target.value as PermissionLevel } })}
        className="w-full shrink-0 text-[16px] sm:w-[17rem] sm:text-[14.5px]"
      />
    </li>
  );
}

function MatrixPanel({ apps, global }: { apps: App[]; global: GlobalPermission }) {
  const results = useQueries({
    queries: apps.map((app) => ({
      queryKey: sk.connections(app.id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.call('GET /apps/:id/connections', { params: { id: app.id }, signal }).then((r) => r.connections),
    })),
  });
  const loading = results.some((r) => r.isPending);
  const failed = results.find((r) => r.isError);
  const rows = apps.flatMap((app, i) => (results[i]?.data ?? []).map((c) => ({ app, c })));
  rows.sort((a, b) => a.app.name.localeCompare(b.app.name) || a.c.label.localeCompare(b.c.label));
  return (
    <Panel title="Each account" description="Override the default for a single account." testId="permission-matrix">
      {failed ? <p className="mb-2 text-[13.5px] text-stop">{errorMessage(failed.error)}</p> : null}
      {rows.length === 0 ? (
        loading ? (
          <p className="text-[14px] text-ink-3" role="status">
            Loading accounts…
          </p>
        ) : (
          <EmptyState title="No accounts connected" body="Connect an app under Apps and it shows up here." />
        )
      ) : (
        <ul>
          {rows.map(({ app, c }) => (
            <MatrixRow key={c.id} app={app} c={c} global={global} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

/** Settings → Permissions (§1.5 A12, §4.3): the global default, auto-pay and per-account overrides. */
export function PermissionsSection() {
  const global = useGlobalPermission();
  const apps = useApps();
  return (
    <div>
      <SectionHeader
        title="Permissions"
        description="How much it may do in your apps. Reading is always allowed; writing follows these settings."
      />
      <Loaded query={global} label="Loading permissions">
        {(g) => {
          const setting = { permission: g.permission, auto_pay_under_usd: g.auto_pay_under_usd ?? null };
          return (
            <>
              <DefaultPanel setting={setting} />
              <AutoPayPanel setting={setting} />
              <ServerTasksPanel />
              <Loaded query={apps} label="Loading apps">
                {(list) => <MatrixPanel apps={list} global={g.permission} />}
              </Loaded>
            </>
          );
        }}
      </Loaded>
    </div>
  );
}
