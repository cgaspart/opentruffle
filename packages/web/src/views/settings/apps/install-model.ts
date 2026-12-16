import type { InstallRequest, InstallSession } from '@opentruffle/shared';

/**
 * Install sessions (§1.5 A7, §3.4 Apps): the box walks an app's install steps and tells the PWA
 * what to render next (`prompt`). The PWA answers forms and files, opens sign-in pages, and
 * polls while the box works or waits on something outside the app (OAuth, device codes).
 */

export type InstallView =
  | { kind: 'working'; message: string; log: string[] }
  | { kind: 'form'; fields: Extract<NonNullable<InstallSession['prompt']>, { type: 'form' }>['fields'] }
  | { kind: 'oauth'; url: string }
  | { kind: 'device_code'; uri: string; code: string; expiresAt: number; expired: boolean }
  | { kind: 'browser_login'; url: string; profile: string }
  | { kind: 'files'; id: string; label: string; accept?: string[] }
  | { kind: 'done'; welcome: string | null }
  | { kind: 'error'; message: string }
  | { kind: 'cancelled' };

/** True when a device-code prompt has expired (reported by the box or past `expires_at`). */
export function isDeviceCodeExpired(s: InstallSession, now = Date.now()): boolean {
  if (s.prompt?.type !== 'device_code') return false;
  return Boolean(s.error && /expir/i.test(s.error)) || now >= s.prompt.expires_at;
}

export function installView(s: InstallSession, now = Date.now()): InstallView {
  if (s.status === 'error') return { kind: 'error', message: s.error ?? 'The install failed.' };
  if (s.status === 'cancelled') return { kind: 'cancelled' };
  if (s.status === 'done') return { kind: 'done', welcome: s.prompt?.type === 'welcome' ? s.prompt.markdown : null };
  const p = s.prompt;
  if (!p || s.status === 'running') {
    return {
      kind: 'working',
      message: p?.type === 'progress' ? p.message : 'Working…',
      log: p?.type === 'progress' ? (p.log ?? []) : [],
    };
  }
  switch (p.type) {
    case 'form':
      return { kind: 'form', fields: p.fields };
    case 'oauth':
      return { kind: 'oauth', url: p.authorize_url };
    case 'device_code':
      return {
        kind: 'device_code',
        uri: p.verification_uri,
        code: p.user_code,
        expiresAt: p.expires_at,
        expired: isDeviceCodeExpired(s, now),
      };
    case 'browser_login':
      return { kind: 'browser_login', url: p.vnc_url, profile: p.profile };
    case 'files':
      return { kind: 'files', id: p.id, label: p.label, ...(p.accept ? { accept: p.accept } : {}) };
    case 'welcome':
      return { kind: 'done', welcome: p.markdown };
    case 'progress':
      return { kind: 'working', message: p.message, log: p.log ?? [] };
  }
}

/** Poll while the box is busy or waiting on a sign-in happening in another tab or device. */
export function pollInterval(s: InstallSession | undefined): number | false {
  if (!s) return false;
  if (s.status === 'running') return 800;
  if (s.status !== 'awaiting_user') return false;
  const t = s.prompt?.type;
  if (t === 'oauth') return 2000;
  if (t === 'device_code') return s.error && /expir/i.test(s.error) ? false : 2000;
  return false;
}

export function progressLabel(s: InstallSession): string | null {
  if (s.step_count <= 1) return null;
  return `Step ${Math.min(s.step_index + 1, s.step_count)} of ${s.step_count}`;
}

export type SourceKind = NonNullable<InstallRequest['kind']>;

/** Guess what an "Add from…" string is: an https MCP URL, a git repo, an OCI image or a path. */
export function guessSourceKind(source: string): SourceKind {
  const s = source.trim();
  if (/^\/|^\.\.?\//.test(s)) return 'local';
  if (/^git@|\.git$|^https?:\/\/(www\.)?(github|gitlab|codeberg)\.(com|org)\/[^/]+\/[^/]+\/?$/.test(s)) return 'git';
  if (/^https?:\/\//.test(s)) return 'remote_mcp';
  if (/^[a-z0-9.-]+(:\d+)?\/[\w./-]+(:[\w.-]+|@sha256:[a-f0-9]{64})?$/.test(s)) return 'oci';
  return 'catalog';
}

export const SOURCE_KIND_LABEL: Record<SourceKind, string> = {
  catalog: 'App catalog',
  remote_mcp: 'Remote MCP server',
  git: 'Git repository',
  oci: 'Container image',
  local: 'Folder on the box',
  upload: 'Uploaded bundle',
};

/**
 * What an "Add from…" source can do while air-gap is on (§6.3): the app store and remote MCP
 * servers are off, and a git clone needs the internet. A folder on the box always works; a
 * container image works only if it is already on the box (nothing can be pulled).
 */
export function airgapSourceVerdict(kind: SourceKind): 'ok' | 'cached_only' | 'blocked' {
  if (kind === 'local' || kind === 'upload') return 'ok';
  if (kind === 'oci') return 'cached_only';
  return 'blocked';
}

/**
 * Verify that a `browser_login` VNC link points strictly to same-origin `/api/browser/vnc`
 * (relative path, or absolute URL matching `origin`). Returns a same-origin path or null.
 */
export function safeVncUrl(
  raw: string | null | undefined,
  origin: string | undefined = typeof window !== 'undefined' ? window.location.origin : undefined,
): string | null {
  const s = raw?.trim();
  if (!s || /[\s"'<>\\]/.test(s)) return null;
  if (/^\/api\/browser\/vnc(?:\?[^\s"'<>\\]*)?$/.test(s)) return s;
  if (!origin) return null;
  try {
    const u = new URL(s);
    if (u.origin === new URL(origin).origin && u.pathname === '/api/browser/vnc') return `${u.pathname}${u.search}`;
  } catch {
    // not a valid URL
  }
  return null;
}

/** A browser File → the `{name, data}` (base64) shape the files step accepts. */
export async function fileToAnswer(f: File): Promise<{ name: string; data: string }> {
  const buf = new Uint8Array(await f.arrayBuffer());
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) bin += String.fromCharCode(...buf.subarray(i, i + chunk));
  return { name: f.name, data: btoa(bin) };
}
