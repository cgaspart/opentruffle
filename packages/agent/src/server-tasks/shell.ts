import { spawn } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { isAbsolute } from 'node:path';
import { preview } from './redact.js';

// These are accident checks for common literal commands. Bash runs with the
// service account's actual privileges. No string filter can sandbox a shell.
export function checkCommand(command: string, protectedPaths: string[]): void {
  if (command.includes('[redacted]') || command.includes('[private key]'))
    throw new Error('A masked secret cannot be used in a command.');
  const plain = command.replace(/['"]/g, '');
  if (
    /\brm\s+(?:-\S+\s+)+\/(?:\*+)?(?:\s|$|[;&|])|\b(?:mkfs(?:\.\w+)?|wipefs|blkdiscard)\b|\bdd\b[^\n;]*\bof=\/dev\//.test(
      plain,
    ) ||
    protectedPaths.some((path) => plain.includes(path))
  ) {
    throw new Error('Refused a disk wipe, root deletion or access to protected OpenTruffle data.');
  }
}

export function shell(
  command: string,
  cwd: string,
  seconds: number,
  signal: AbortSignal,
  live: (text: string) => void,
) {
  signal.throwIfAborted();
  if (!isAbsolute(cwd)) throw new Error('Use an absolute working directory.');
  return new Promise<{ output: string; failed: boolean }>((resolve, reject) => {
    const home = homedir();
    const child = spawn('/bin/bash', ['--noprofile', '--norc', '-o', 'pipefail', '-c', command], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Do not pass along vault locations, API credentials or shell startup hooks.
      env: {
        HOME: home,
        USER: userInfo().username,
        LANG: process.env.LANG || 'C.UTF-8',
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        TERM: 'dumb',
        ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
      },
    });
    let text = '';
    let clipped = false;
    let timedOut = false;
    let sent = 0;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const collect = (chunk: string) => {
      text += chunk;
      if (text.length > 32768) {
        text = `${text.slice(0, 4096)}\n… [truncated] …\n${text.slice(-16384)}`;
        clipped = true;
      }
      if (!signal.aborted && Date.now() - sent >= 350) {
        sent = Date.now();
        live(preview(text, 1500));
      }
    };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    const kill = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        /* group already exited */
      }
    };
    const stop = () => {
      if (killTimer) return;
      kill('SIGTERM');
      killTimer = setTimeout(() => {
        kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1000);
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      stop();
    }, seconds * 1000);
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', reject);
    child.once('close', (code, sig) => {
      signal.removeEventListener('abort', stop);
      clearTimeout(deadline);
      if (killTimer) {
        clearTimeout(killTimer);
        kill('SIGKILL');
      }
      if (signal.aborted) return reject(signal.reason);
      const status = timedOut ? 'Timed out' : sig ? `Signal ${sig}` : `Exit ${code}`;
      resolve({
        output: `${status + (clipped ? ' (output clipped)' : '')}\n${preview(text, 8000)}`,
        failed: timedOut || code !== 0,
      });
    });
  });
}
