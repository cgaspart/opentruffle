import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  Clock,
  CustomModelDownloadProgress,
  CustomModelEntry,
  DiscoveredModelCandidate,
  HostCommandResult,
  HostCommandRunner,
  JsonObject,
  Logger,
  ServerTask,
  ServerTaskFileChange,
  ServerTaskGrant,
  ServerTaskHostPort,
  ServerTaskOperationKind,
  ServerTaskPlannedOp,
  ServerTasksPolicy,
  SettingsRepo,
  SqlDb,
  TailscaleConnectResult,
  TailscaleInspection,
} from '@opentruffle/shared';
import { audit } from '../tools/gate.js';
import { applySafeFileEdit, resolveWithinRoots, undoSafeFileChange } from './fs-ops.js';
import type { ResourceLockManager } from './locks.js';
import { capOutput, opFingerprint, redactText } from './redact.js';
import type { ServerTaskStore } from './store.js';

export class HostBoundaryError extends Error {
  constructor(
    readonly code:
      | 'unauthorized'
      | 'revoked'
      | 'expired'
      | 'policy_changed'
      | 'airgap'
      | 'scope_mismatch'
      | 'invalid_identifier'
      | 'unavailable'
      | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'HostBoundaryError';
  }
}

/** Strict Linux package and systemd unit identifier allowlist (no shell metacharacters). */
export const PACKAGE_NAME_RE = /^[a-z0-9][a-z0-9._+@-]{0,127}$/i;
export const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9._@-]{0,127}$/i;

/** Operations that require outbound internet access and are refused in air-gap mode. */
const NETWORK_OPS = new Set<ServerTaskOperationKind>([
  'model_download',
  'tailscale_install',
  'tailscale_connect',
  'tailscale_serve',
  'package_install',
]);

/** Safe minimal environment for isolated project commands (strips all secrets, tokens and box env). */
function scrubbedEnv(): Record<string, string> {
  const out: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    HOME: tmpdir(),
    TMPDIR: tmpdir(),
    TERM: 'dumb',
    CI: '1',
    NO_COLOR: '1',
  };
  return out;
}

/** Default direct-argv command runner with process-group termination on AbortSignal. */
export const defaultHostCommandRunner: HostCommandRunner = (cmd, args, opts = {}) => {
  return new Promise<HostCommandResult>((resolveDone) => {
    const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? scrubbedEnv(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const MAX_CAPTURE = 64 * 1024;
    const append = (cur: string, chunk: Buffer) => {
      const next = cur + chunk.toString('utf8');
      return next.length > MAX_CAPTURE ? next.slice(next.length - MAX_CAPTURE) : next;
    };
    child.stdout?.on('data', (c: Buffer) => {
      stdout = append(stdout, c);
    });
    child.stderr?.on('data', (c: Buffer) => {
      stderr = append(stderr, c);
    });

    const killGroup = () => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {
            // already exited
          }
        }
        const force = setTimeout(() => {
          if (child.pid !== undefined) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              // already exited
            }
          }
        }, 2000);
        force.unref?.();
      }
    };

    const onAbort = () => killGroup();
    if (opts.signal?.aborted) killGroup();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    timer.unref?.();

    child.once('error', (err) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      const code = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 1;
      resolveDone({ code, stdout, stderr: `${stderr}\n${err.message}`.trim(), signal: null, timedOut: false });
    });

    child.once('close', (code, sig) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolveDone({
        code: code ?? (sig ? 128 : 1),
        stdout,
        stderr,
        signal: sig,
        timedOut,
      });
    });
  });
};

function detectLinuxPlatform(): {
  platform: string;
  arch: string;
  distro?: string;
  packageManager?: 'apt' | 'dnf' | 'pacman' | null;
} {
  let distro: string | undefined;
  try {
    if (existsSync('/etc/os-release')) {
      const m = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(readFileSync('/etc/os-release', 'utf8'));
      distro = m?.[1];
    }
  } catch {
    // ignore
  }
  const packageManager: 'apt' | 'dnf' | 'pacman' | null = existsSync('/usr/bin/apt-get')
    ? 'apt'
    : existsSync('/usr/bin/dnf')
      ? 'dnf'
      : existsSync('/usr/bin/pacman')
        ? 'pacman'
        : null;
  return { platform: process.platform, arch: process.arch, ...(distro ? { distro } : {}), packageManager };
}

function defaultFreeDisk(): number {
  try {
    const st = statfsSync('/');
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return 0;
  }
}

export interface HostExecutorDeps {
  db: SqlDb;
  clock: Clock;
  settings: SettingsRepo;
  log: Logger;
  store: ServerTaskStore;
  locks: ResourceLockManager;
  host?: ServerTaskHostPort;
  backupsDir: string;
  newId: () => string;
}

export interface MachineInspection {
  platform: string;
  arch: string;
  distro?: string;
  packageManager: 'apt' | 'dnf' | 'pacman' | null;
  freeDiskBytes: number;
  customModelCount: number;
  customModelsBytes: number;
  tailscale?: TailscaleInspection;
  packagePresence: Record<string, boolean>;
  serviceStates: Record<string, string>;
}

/**
 * Local host boundary between sub-agent workers and the operating system (docs/server-tasks.md).
 *
 * Every mutating operation re-verifies the live grant, live task state, live settings/policy
 * version, air-gap state, parent grant narrowing, and exact operation fingerprint before touching
 * the host. Every check and execution is recorded in `audit_log`.
 */
export class HostBoundaryExecutor {
  private readonly runCmd: HostCommandRunner;
  private readonly log: Logger;

  constructor(private readonly d: HostExecutorDeps) {
    this.runCmd = d.host?.runCommand ?? defaultHostCommandRunner;
    this.log = d.log.child({ mod: 'host-executor' });
  }

  get customModels() {
    return this.d.host?.customModels;
  }

  get tailscale() {
    return this.d.host?.tailscale;
  }

  /**
   * Non-sensitive read-only inspection permitted before approval (platform, free space,
   * package presence, service state, model inventory, Tailscale state). Never reads arbitrary
   * user files, logs, or environment variables.
   */
  async inspect(o: {
    checkTailscale?: boolean;
    packages?: readonly string[];
    services?: readonly string[];
    signal?: AbortSignal;
  }): Promise<MachineInspection> {
    const plat = this.d.host?.platformInfo ? this.d.host.platformInfo() : detectLinuxPlatform();
    const freeDiskBytes = this.d.host?.freeDiskBytes ? this.d.host.freeDiskBytes() : defaultFreeDisk();
    const customList = this.d.host?.customModels?.list() ?? [];
    const customModelsBytes = this.d.host?.customModels?.totalBytes() ?? 0;

    let tailscale: TailscaleInspection | undefined;
    if (o.checkTailscale && this.d.host?.tailscale) {
      tailscale = await this.d.host.tailscale.inspect();
    }

    const packagePresence: Record<string, boolean> = {};
    for (const pkg of o.packages ?? []) {
      if (!PACKAGE_NAME_RE.test(pkg)) continue;
      packagePresence[pkg] = await this.isPackageInstalled(pkg, plat.packageManager ?? null, o.signal);
    }

    const serviceStates: Record<string, string> = {};
    for (const svc of o.services ?? []) {
      if (!SERVICE_NAME_RE.test(svc)) continue;
      serviceStates[svc] = await this.checkServiceState(svc, o.signal);
    }

    return {
      platform: plat.platform,
      arch: plat.arch,
      ...(plat.distro ? { distro: plat.distro } : {}),
      packageManager: plat.packageManager ?? null,
      freeDiskBytes,
      customModelCount: customList.length,
      customModelsBytes,
      ...(tailscale ? { tailscale } : {}),
      packagePresence,
      serviceStates,
    };
  }

  private async isPackageInstalled(
    pkg: string,
    pm: 'apt' | 'dnf' | 'pacman' | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      if (pm === 'apt') {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: dpkg-query format token, not a JS template
        const r = await this.runCmd('dpkg-query', ['-W', '-f=${Status}', pkg], {
          timeoutMs: 10_000,
          ...(signal ? { signal } : {}),
        });
        return r.code === 0 && r.stdout.includes('install ok installed');
      }
      if (pm === 'dnf') {
        const r = await this.runCmd('rpm', ['-q', pkg], { timeoutMs: 10_000, ...(signal ? { signal } : {}) });
        return r.code === 0;
      }
      if (pm === 'pacman') {
        const r = await this.runCmd('pacman', ['-Q', pkg], { timeoutMs: 10_000, ...(signal ? { signal } : {}) });
        return r.code === 0;
      }
      const r = await this.runCmd('which', [pkg], { timeoutMs: 5000, ...(signal ? { signal } : {}) });
      return r.code === 0;
    } catch {
      return false;
    }
  }

  private async checkServiceState(svc: string, signal?: AbortSignal): Promise<string> {
    try {
      const r = await this.runCmd('systemctl', ['is-active', svc], {
        timeoutMs: 10_000,
        ...(signal ? { signal } : {}),
      });
      const out = r.stdout.trim();
      return out || (r.code === 0 ? 'active' : 'inactive');
    } catch {
      return 'unknown';
    }
  }

  /**
   * Live grant & policy enforcement at execution time. Throws HostBoundaryError on any violation.
   */
  verifyLiveAuthorization(task: ServerTask, op: ServerTaskPlannedOp): ServerTaskGrant {
    const now = this.d.clock.now();
    const policy: ServerTasksPolicy = this.d.settings.get('server_tasks');
    const airgap = this.d.settings.get('airgap');

    const fail: (code: HostBoundaryError['code'], msg: string) => never = (code, msg) => {
      audit(this.d.db, this.d.clock, {
        actor: `server-task:${task.id}`,
        action: 'server_task.boundary_denied',
        target: `${op.kind}:${op.target}`,
        details: { code, op_id: op.op_id, reason: msg },
      });
      throw new HostBoundaryError(code, msg);
    };

    if (!policy.enabled) {
      fail('policy_changed', 'Server tasks are disabled in Settings.');
    }
    if (airgap && (NETWORK_OPS.has(op.kind) || op.network_exposure !== 'none')) {
      fail('airgap', 'Air-gap mode blocks internet and tailnet operations.');
    }
    if (task.status !== 'running' && task.status !== 'verifying') {
      fail('revoked', `Task ${task.id} is not active (${task.status}).`);
    }
    if (!task.grant_id) {
      fail('unauthorized', `Task ${task.id} has no authorization grant.`);
    }
    const grant = this.d.store.getGrant(task.grant_id);
    if (!grant) {
      fail('unauthorized', `Grant ${task.grant_id} not found.`);
    }
    if (grant.task_id !== task.id) {
      fail('scope_mismatch', `Grant ${grant.id} belongs to another task (${grant.task_id}).`);
    }
    if (grant.revoked_at !== null) {
      fail('revoked', `Grant ${grant.id} was revoked${grant.revoke_reason ? `: ${grant.revoke_reason}` : ''}.`);
    }
    if (grant.expires_at <= now) {
      fail('expired', `Grant ${grant.id} expired.`);
    }
    if (grant.plan_revision !== task.plan_revision) {
      fail(
        'scope_mismatch',
        `Grant revision (${grant.plan_revision}) does not match task plan revision (${task.plan_revision}).`,
      );
    }

    // Policy drift check between approval and execution.
    if (grant.policy_version !== policy.policy_version) {
      if (op.kind === 'advanced_command' && !policy.allow_advanced_commands) {
        fail('policy_changed', 'Advanced commands were disabled after approval.');
      }
      if (op.privileged && policy.system_changes === 'disabled') {
        fail('policy_changed', 'System changes were disabled after approval.');
      }
      if (grant.auto_granted && op.kind === 'model_download' && !policy.auto_model_downloads) {
        fail('policy_changed', 'Automatic model downloads were turned off after the grant was created.');
      }
      if (grant.auto_granted && (op.kind === 'file_edit' || op.kind === 'isolated_command')) {
        // Auto-granted folder ops must still be inside a live authorized project folder!
        try {
          resolveWithinRoots(policy.project_folders, op.target);
        } catch {
          fail('policy_changed', `Folder ${op.target} is no longer in the authorized project folders.`);
        }
      }
    }

    // Exact cryptographic operation fingerprint check.
    const expectedFp = opFingerprint(op.kind, op.target, op.details);
    const match = grant.approved_ops.find(
      (a) => a.op_id === op.op_id && a.kind === op.kind && a.target === op.target && a.fingerprint === expectedFp,
    );
    if (!match) {
      fail(
        'scope_mismatch',
        `Operation ${op.op_id} (${op.kind} on ${op.target}) is not covered by the approved grant.`,
      );
    }

    // Narrowing invariant: if this is a child grant, its parent grant must ALSO be live and compatible.
    if (grant.parent_grant_id) {
      const parentGrant = this.d.store.getGrant(grant.parent_grant_id);
      if (!parentGrant || parentGrant.revoked_at !== null || parentGrant.expires_at <= now) {
        fail('revoked', 'Parent task grant is no longer active.');
      }
      if (parentGrant.max_bytes !== null && op.estimated_bytes !== null && op.estimated_bytes > parentGrant.max_bytes) {
        fail('scope_mismatch', 'Child operation exceeds parent grant byte budget.');
      }
    }

    audit(this.d.db, this.d.clock, {
      actor: `server-task:${task.id}`,
      action: 'server_task.boundary_allowed',
      target: `${op.kind}:${op.target}`,
      details: { grant_id: grant.id, op_id: op.op_id, plan_revision: grant.plan_revision },
    });
    return grant;
  }

  // ---- typed executors -----------------------------------------------------------------------

  async executeModelDownload(
    task: ServerTask,
    op: ServerTaskPlannedOp,
    candidate: DiscoveredModelCandidate,
    signal: AbortSignal,
    onProgress: (p: CustomModelDownloadProgress) => void,
  ): Promise<CustomModelEntry> {
    const grant = this.verifyLiveAuthorization(task, op);
    const catalog = this.d.host?.customModels;
    if (!catalog) {
      throw new HostBoundaryError('unavailable', 'Custom model catalog is not configured on this box.');
    }
    const policy = this.d.settings.get('server_tasks');
    const budgetBytes = Math.min(
      policy.model_storage_budget_gb * 1024 ** 3,
      grant.max_bytes ?? Number.MAX_SAFE_INTEGER,
    );
    const lockKey = `model:${candidate.repo}:${candidate.filename}`;
    return await this.d.locks.withLocks(
      [lockKey],
      async () => {
        // Re-verify after waiting for any lock!
        this.verifyLiveAuthorization(this.d.store.requireTask(task.id), op);
        return await catalog.download(candidate, { budgetBytes, signal }, onProgress);
      },
      signal,
    );
  }

  async executeTailscaleInstall(
    task: ServerTask,
    op: ServerTaskPlannedOp,
    signal: AbortSignal,
    onUninterruptible?: (active: boolean) => void,
  ): Promise<{ ok: boolean; detail: string }> {
    this.verifyLiveAuthorization(task, op);
    const ts = this.d.host?.tailscale;
    if (!ts) throw new HostBoundaryError('unavailable', 'Tailscale host integration is unavailable.');
    return await this.d.locks.withLocks(
      ['package_manager', 'tailscale'],
      async () => {
        this.verifyLiveAuthorization(this.d.store.requireTask(task.id), op);
        const before = await ts.inspect();
        if (before.installed) {
          return { ok: true, detail: 'Tailscale is already installed.' };
        }
        onUninterruptible?.(true);
        try {
          return await ts.install(signal);
        } finally {
          onUninterruptible?.(false);
        }
      },
      signal,
    );
  }

  async executeTailscaleConnect(
    task: ServerTask,
    op: ServerTaskPlannedOp,
    loginServer: string | null | undefined,
    signal: AbortSignal,
  ): Promise<TailscaleConnectResult> {
    this.verifyLiveAuthorization(task, op);
    const ts = this.d.host?.tailscale;
    if (!ts) throw new HostBoundaryError('unavailable', 'Tailscale host integration is unavailable.');
    return await this.d.locks.withLocks(
      ['tailscale'],
      async () => {
        this.verifyLiveAuthorization(this.d.store.requireTask(task.id), op);
        return await ts.connect(loginServer, signal);
      },
      signal,
    );
  }

  /**
   * Enable Tailscale Serve with remote-access protection: snapshots the existing Serve config
   * before changing it and rolls back automatically if verification fails.
   */
  async executeTailscaleServe(
    task: ServerTask,
    op: ServerTaskPlannedOp,
    loginServer: string | null | undefined,
    signal: AbortSignal,
  ): Promise<{ url: string | null; detail: string }> {
    this.verifyLiveAuthorization(task, op);
    const ts = this.d.host?.tailscale;
    if (!ts) throw new HostBoundaryError('unavailable', 'Tailscale host integration is unavailable.');
    return await this.d.locks.withLocks(
      ['tailscale'],
      async () => {
        this.verifyLiveAuthorization(this.d.store.requireTask(task.id), op);
        const snapshot = await ts.snapshotServe();
        try {
          const res = await ts.enableServe(loginServer);
          const check = await ts.inspect();
          if (!check.serve_ours || !res.url) {
            await ts.restoreServe(snapshot);
            throw new HostBoundaryError(
              'failed',
              'Tailscale Serve verification failed; rolled back previous configuration.',
            );
          }
          return res;
        } catch (err) {
          if (!(err instanceof HostBoundaryError)) {
            await ts.restoreServe(snapshot).catch((rbErr) => {
              this.log.warn('tailscale serve rollback failed', { err: String(rbErr) });
            });
          }
          throw err;
        }
      },
      signal,
    );
  }

  async executeFileEdit(
    task: ServerTask,
    op: ServerTaskPlannedOp,
    content: string,
    expectedBeforeSha256: string | null | undefined,
    signal: AbortSignal,
  ): Promise<ServerTaskFileChange> {
    const grant = this.verifyLiveAuthorization(task, op);
    const allowedRoots = grant.allowed_paths;
    const resolved = resolveWithinRoots(allowedRoots, op.target);
    return await this.d.locks.withLocks(
      [`file:${resolved.fullPath}`],
      async () => {
        this.verifyLiveAuthorization(this.d.store.requireTask(task.id), op);
        const changeId = this.d.newId();
        const edited = applySafeFileEdit({
          allowedRoots,
          path: resolved.fullPath,
          content,
          backupsDir: this.d.host?.backupsDir ?? this.d.backupsDir,
          taskId: task.id,
          changeId,
          ...(expectedBeforeSha256 !== undefined ? { expectedBeforeSha256 } : {}),
        });
        const record: ServerTaskFileChange = {
          id: changeId,
          task_id: task.id,
          path: edited.fullPath,
          action: edited.action,
          before_sha256: edited.beforeSha256,
          after_sha256: edited.afterSha256,
          backup_path: edited.backupPath,
          diff_preview: edited.diffPreview,
          undone_at: null,
          created_at: this.d.clock.now(),
        };
        return this.d.store.insertFileChange(record);
      },
      signal,
    );
  }

  async undoFileChange(
    task: ServerTask,
    change: ServerTaskFileChange,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const grant = task.grant_id ? this.d.store.getGrant(task.grant_id) : undefined;
    const policy = this.d.settings.get('server_tasks');
    const roots = [...new Set([...(grant?.allowed_paths ?? []), ...policy.project_folders])];
    return await this.d.locks.withLocks([`file:${change.path}`], async () => {
      const res = undoSafeFileChange(change, roots);
      if (res.ok) this.d.store.markFileChangeUndone(change.id);
      return res;
    });
  }

  async executeIsolatedCommand(
    task: ServerTask,
    op: ServerTaskPlannedOp,
    argv: readonly string[],
    cwd: string,
    signal: AbortSignal,
  ): Promise<{ exit_code: number; stdout: string; stderr: string; truncated: boolean }> {
    const grant = this.verifyLiveAuthorization(task, op);
    if (argv.length === 0 || !argv[0]) {
      throw new HostBoundaryError('invalid_identifier', 'Command executable is missing.');
    }
    const { fullPath: safeCwd } = resolveWithinRoots(grant.allowed_paths, join(cwd, '.keep-check'));
    const actualCwd = safeCwd.slice(0, -'/.keep-check'.length);
    const res = await this.runCmd(argv[0], argv.slice(1), {
      cwd: actualCwd,
      env: scrubbedEnv(),
      timeoutMs: 10 * 60_000,
      signal,
    });
    const out = capOutput(res.stdout, 3500);
    const err = capOutput(res.stderr, 2000);
    return {
      exit_code: res.code,
      stdout: out.text,
      stderr: err.text,
      truncated: out.truncated || err.truncated,
    };
  }

  async executePackageInstall(
    task: ServerTask,
    op: ServerTaskPlannedOp,
    pkg: string,
    pm: 'apt' | 'dnf' | 'pacman',
    signal: AbortSignal,
    onUninterruptible?: (active: boolean) => void,
  ): Promise<{ ok: boolean; exit_code: number; output: string }> {
    const grant = this.verifyLiveAuthorization(task, op);
    if (!PACKAGE_NAME_RE.test(pkg)) {
      throw new HostBoundaryError('invalid_identifier', `Invalid package identifier: ${pkg}`);
    }
    if (!grant.allowed_packages.includes(pkg)) {
      throw new HostBoundaryError('scope_mismatch', `Package ${pkg} is not in the approved package list.`);
    }
    return await this.d.locks.withLocks(
      ['package_manager'],
      async () => {
        this.verifyLiveAuthorization(this.d.store.requireTask(task.id), op);
        onUninterruptible?.(true);
        try {
          let cmd: string;
          let args: string[];
          if (pm === 'apt') {
            cmd = 'apt-get';
            args = ['install', '-y', '-q', '--no-install-recommends', pkg];
          } else if (pm === 'dnf') {
            cmd = 'dnf';
            args = ['install', '-y', '-q', pkg];
          } else {
            cmd = 'pacman';
            args = ['-S', '--noconfirm', '--needed', pkg];
          }
          const res = await this.runCmd(cmd, args, {
            env: { ...scrubbedEnv(), DEBIAN_FRONTEND: 'noninteractive' },
            timeoutMs: 15 * 60_000,
            // Do not SIGKILL mid-transaction; wait for current package transaction to finish cleanly.
          });
          const combined = capOutput([res.stdout, res.stderr].filter(Boolean).join('\n'), 3000);
          return { ok: res.code === 0, exit_code: res.code, output: combined.text };
        } finally {
          onUninterruptible?.(false);
        }
      },
      signal,
    );
  }

  async executeServiceManage(
    task: ServerTask,
    op: ServerTaskPlannedOp,
    service: string,
    action: 'start' | 'restart' | 'enable',
    signal: AbortSignal,
  ): Promise<{ ok: boolean; state: string; output: string }> {
    const grant = this.verifyLiveAuthorization(task, op);
    if (!SERVICE_NAME_RE.test(service)) {
      throw new HostBoundaryError('invalid_identifier', `Invalid service name: ${service}`);
    }
    if (!grant.allowed_services.includes(service)) {
      throw new HostBoundaryError('scope_mismatch', `Service ${service} is not in the approved service list.`);
    }
    return await this.d.locks.withLocks(
      [`service:${service}`],
      async () => {
        this.verifyLiveAuthorization(this.d.store.requireTask(task.id), op);
        const args = action === 'enable' ? ['enable', '--now', service] : [action, service];
        const res = await this.runCmd('systemctl', args, { timeoutMs: 60_000, signal });
        const state = await this.checkServiceState(service, signal);
        const combined = capOutput([res.stdout, res.stderr].filter(Boolean).join('\n'), 2000);
        return { ok: res.code === 0 && state === 'active', state, output: combined.text };
      },
      signal,
    );
  }

  async executeAdvancedCommand(
    task: ServerTask,
    op: ServerTaskPlannedOp,
    command: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<{ exit_code: number; stdout: string; stderr: string; truncated: boolean }> {
    this.verifyLiveAuthorization(task, op);
    const res = await this.runCmd('/bin/sh', ['-c', command], {
      cwd,
      env: scrubbedEnv(),
      timeoutMs: 15 * 60_000,
      signal,
    });
    const out = capOutput(res.stdout, 4000);
    const err = capOutput(res.stderr, 2000);
    return {
      exit_code: res.code,
      stdout: redactText(out.text),
      stderr: redactText(err.text),
      truncated: out.truncated || err.truncated,
    };
  }
}

export function buildIntendedEffect(op: ServerTaskPlannedOp): JsonObject {
  return {
    op_id: op.op_id,
    kind: op.kind,
    target: op.target,
    summary: op.summary,
    fingerprint: opFingerprint(op.kind, op.target, op.details),
  };
}
