import { spawn } from 'node:child_process';

/** Outcome of one external command (systemctl, tailscale, journalctl, …). */
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs an external command without a shell. Injectable so every hardware- or root-touching
 * operation (polkit-managed units, Tailscale, the journal) is testable with a fake.
 */
export type CommandRunner = (
  cmd: string,
  args: readonly string[],
  o?: { timeoutMs?: number; input?: string },
) => Promise<CommandResult>;

/** Missing binaries resolve with code 127 (like a shell) instead of throwing. */
export const execCommand: CommandRunner = (cmd, args, o = {}) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (r: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, [...args], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    } catch (err) {
      resolve({ code: 127, stdout: '', stderr: (err as Error).message });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      done({ code: 124, stdout, stderr: `${stderr}\n${cmd}: timed out after ${o.timeoutMs} ms`.trim() });
    }, o.timeoutMs ?? 30_000);
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += d;
    });
    child.stderr?.setEncoding('utf8').on('data', (d: string) => {
      if (stderr.length < 1024 * 1024) stderr += d;
    });
    child.on('error', (err: NodeJS.ErrnoException) =>
      done({ code: err.code === 'ENOENT' ? 127 : 1, stdout, stderr: `${stderr}${err.message}` }),
    );
    child.on('close', (code) => done({ code: code ?? 1, stdout, stderr }));
    if (o.input !== undefined) child.stdin?.end(o.input);
    else child.stdin?.end();
  });

/** A short description of a failed command for error messages. */
export function commandError(cmd: string, args: readonly string[], r: CommandResult): string {
  const detail = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ');
  return `${[cmd, ...args].join(' ')} exited with ${r.code}${detail ? `: ${detail}` : ''}`;
}
