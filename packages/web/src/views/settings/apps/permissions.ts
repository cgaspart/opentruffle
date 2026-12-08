import type { Connection, ConnectionStatus, GlobalPermission, PermissionLevel } from '@opentruffle/shared';

/**
 * Per-account permissions (§1.5 A12, §4.3): Read only (default), Read and write, Auto review
 * (a reviewer pass guided by the person's notes). `default` follows the global setting.
 */

export const GLOBAL_PERMISSIONS: readonly { value: GlobalPermission; label: string; hint: string }[] = [
  { value: 'read_only', label: 'Read only', hint: 'It can look things up but never change anything.' },
  {
    value: 'read_write',
    label: 'Read and write',
    hint: 'It can act on your behalf. Payments and proactive actions still ask first.',
  },
  {
    value: 'auto_review',
    label: 'Auto review',
    hint: 'A second pass checks each action against your notes and asks you when unsure.',
  },
];

export const PERMISSION_LABEL: Record<PermissionLevel, string> = {
  default: 'Use default',
  read_only: 'Read only',
  read_write: 'Read and write',
  auto_review: 'Auto review',
};

export function effectivePermission(p: PermissionLevel, global: GlobalPermission): GlobalPermission {
  return p === 'default' ? global : p;
}

/** "Read only (default)" for connections that follow the global setting. */
export function permissionSummary(p: PermissionLevel, global: GlobalPermission): string {
  const eff = PERMISSION_LABEL[effectivePermission(p, global)];
  return p === 'default' ? `${eff} (default)` : eff;
}

export const STATUS_LABEL: Record<ConnectionStatus, string> = {
  ok: 'Connected',
  needs_auth: 'Needs sign-in',
  error: 'Error',
  disabled: 'Disabled',
};

export function statusTone(s: ConnectionStatus): 'go' | 'warn' | 'stop' | 'muted' {
  if (s === 'ok') return 'go';
  if (s === 'needs_auth') return 'warn';
  if (s === 'error') return 'stop';
  return 'muted';
}

/** Connections needing attention first, then by label. */
export function sortConnections(list: readonly Connection[]): Connection[] {
  const rank = (c: Connection) => (c.status === 'needs_auth' ? 0 : c.status === 'error' ? 1 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
}

/** Parse "12.50" / "$12" into a non-negative amount, or null for empty (always ask). */
export function parseUsd(raw: string): number | null | 'invalid' {
  const s = raw.trim().replace(/^\$/, '');
  if (!s) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return 'invalid';
  return Number(s);
}
