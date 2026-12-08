import { BUILTIN_TOOL_ARGS, type JSONSchema, type Tool, type ToolProvider, type ToolResult } from '@opentruffle/shared';
import { z } from 'zod';
import type { StoredAttachment } from './attachments.js';
import { type BrowserDriver, BrowserError, DEFAULT_PROFILE, type PageInfo } from './driver.js';
import { checkUrl } from './urls.js';

// ---------------------------------------------------------------------------
// browser_open / snapshot / click / type / select / screenshot / close (§4.2, provider 'browser').
// Reads (open, snapshot, screenshot, close) are read-only; click, type and select can submit
// forms or buy things, so they are classed destructive and the permission gate applies (§4.10).
// ---------------------------------------------------------------------------

/** Characters of a snapshot returned to the model. */
export const SNAPSHOT_CHARS = 30_000;

/** `{{secret:<key>}}` in browser_type text is replaced from the profile's vault record. */
export const SECRET_PLACEHOLDER = /\{\{secret:([A-Za-z0-9_.-]{1,64})\}\}/g;

export interface BrowserToolsHost {
  driver: BrowserDriver;
  airgap(): boolean;
  /** The noVNC sign-in page for a profile (optionally opening `url`). */
  loginUrl(profile: string, url?: string): string;
  saveScreenshot(png: Buffer, page: PageInfo & { profile: string }): StoredAttachment;
  /** Values for `{{secret:key}}` placeholders (vault record `browser.<profile>`). */
  secrets(profile: string): Promise<Record<string, unknown> | null>;
}

const jsonSchemaOf = (s: z.ZodType): JSONSchema => {
  const { $schema: _drop, ...rest } = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as Record<
    string,
    unknown
  >;
  return rest;
};

const where = (p: PageInfo) => `${p.title || '(untitled)'} — ${p.url}`;

function failure(err: unknown, profile: string): ToolResult {
  if (err instanceof BrowserError) {
    const hint =
      err.code === 'stale_ref' || err.code === 'not_found'
        ? ' Take a new browser_snapshot and use a ref from it.'
        : err.code === 'covered'
          ? ' Something covers the element (a banner or dialog): snapshot, close it, then retry.'
          : err.code === 'unavailable'
            ? ' The browser service is not running.'
            : '';
    return { content: `Browser (${profile}): ${err.message}.${hint}`.replace(/\.\./g, '.'), isError: true };
  }
  return { content: `Browser (${profile}) failed: ${(err as Error).message}`, isError: true };
}

const PROFILE_HELP =
  'profile: the persistent browser profile (one per site or account, e.g. "amc"; default "default"); its sign-ins persist.';

export function browserTools(host: BrowserToolsHost): Tool[] {
  const A = BUILTIN_TOOL_ARGS;
  const tool = <S extends z.ZodType>(
    name: string,
    description: string,
    schema: S,
    annotations: Tool['annotations'],
    fn: (args: z.infer<S>, profile: string) => Promise<ToolResult>,
  ): Tool => ({
    name,
    description,
    inputSchema: jsonSchemaOf(schema),
    annotations,
    async execute(raw) {
      const p = schema.safeParse(raw);
      if (!p.success) return { content: `Invalid arguments: ${z.prettifyError(p.error)}`, isError: true };
      const profile = ((p.data as { profile?: string }).profile ?? DEFAULT_PROFILE).trim() || DEFAULT_PROFILE;
      try {
        return await fn(p.data, profile);
      } catch (err) {
        return failure(err, profile);
      }
    },
  });
  const READ = { readOnlyHint: true };
  const WRITE = { readOnlyHint: false, destructiveHint: true };

  return [
    tool(
      'browser_open',
      `Open a web page in the local browser. ${PROFILE_HELP} Then read it with browser_snapshot. If the site needs the user to sign in, give them the returned login_url.`,
      A.browser_open,
      READ,
      async (a, profile) => {
        const url = checkUrl(a.url, { airgap: host.airgap() });
        const page = await host.driver.open(profile, url.href);
        const login_url = host.loginUrl(profile, page.url || url.href);
        return {
          content: `Opened ${where(page)} (profile ${profile}). Read it with browser_snapshot. If the site asks the user to sign in, send them this link to sign in themselves: ${login_url}`,
          data: { ...page, profile, login_url },
        };
      },
    ),
    tool(
      'browser_snapshot',
      `Read the current page as an accessibility tree; elements carry refs like [ref=e12] for browser_click/type/select. Refs expire when the page changes. ${PROFILE_HELP}`,
      A.browser_snapshot,
      READ,
      async (_a, profile) => {
        const s = await host.driver.snapshot(profile);
        const text = s.text.length > SNAPSHOT_CHARS ? `${s.text.slice(0, SNAPSHOT_CHARS)}\n… (truncated)` : s.text;
        return {
          content: `Page: ${where(s)}\n\n${text || '(empty page)'}`,
          data: { url: s.url, title: s.title, profile, refs: Object.keys(s.refs).length },
        };
      },
    ),
    tool(
      'browser_click',
      `Click an element by its snapshot ref (e.g. "e12"). Can submit forms or confirm purchases, so it may need the user's approval. ${PROFILE_HELP}`,
      A.browser_click,
      WRITE,
      async (a, profile) => {
        const page = await host.driver.click(profile, a.ref);
        return {
          content: `Clicked ${a.ref}. Now on ${where(page)}. Take a new snapshot before using refs again.`,
          data: { ...page, profile },
        };
      },
    ),
    tool(
      'browser_type',
      `Replace the text of a field (snapshot ref) and optionally press Enter (submit). {{secret:<key>}} inserts a credential the user stored for this profile without revealing it. ${PROFILE_HELP}`,
      A.browser_type,
      WRITE,
      async (a, profile) => {
        let text = a.text;
        const keys = [...a.text.matchAll(SECRET_PLACEHOLDER)].map((m) => m[1]!);
        if (keys.length) {
          const rec = (await host.secrets(profile)) ?? {};
          const missing = keys.filter((k) => typeof rec[k] !== 'string');
          if (missing.length) {
            return {
              content: `No stored credential ${missing.map((k) => `"${k}"`).join(', ')} for profile ${profile}. Ask the user to sign in through the login link instead.`,
              isError: true,
            };
          }
          text = a.text.replace(SECRET_PLACEHOLDER, (_m, k: string) => rec[k] as string);
        }
        const page = await host.driver.type(profile, a.ref, text, { submit: a.submit === true });
        return {
          content: `Typed into ${a.ref}${a.submit ? ' and pressed Enter' : ''}. Now on ${where(page)}. Take a new snapshot before using refs again.`,
          data: { ...page, profile },
        };
      },
    ),
    tool(
      'browser_select',
      `Choose an option of a dropdown (snapshot ref) by its value or visible label. ${PROFILE_HELP}`,
      A.browser_select,
      WRITE,
      async (a, profile) => {
        const r = await host.driver.select(profile, a.ref, a.value);
        return {
          content: `Selected ${r.selected.join(', ') || a.value} in ${a.ref}. Now on ${where(r)}.`,
          data: { url: r.url, title: r.title, selected: r.selected, profile },
        };
      },
    ),
    tool(
      'browser_screenshot',
      `Take a PNG screenshot of the current page (full_page for the whole page); it is saved as an attachment the user can see. ${PROFILE_HELP}`,
      A.browser_screenshot,
      READ,
      async (a, profile) => {
        const shot = await host.driver.screenshot(profile, { fullPage: a.full_page === true });
        const att = host.saveScreenshot(shot.png, { url: shot.url, title: shot.title, profile });
        return {
          content: `Screenshot of ${where(shot)} saved as attachment ${att.id} (PNG, ${Math.ceil(att.bytes / 1024)} KB).`,
          data: { attachment_id: att.id, mime: att.mime, url: shot.url, title: shot.title, profile },
        };
      },
    ),
    tool(
      'browser_close',
      `Close the browser for a profile (its sign-ins are kept). ${PROFILE_HELP}`,
      A.browser_close,
      READ,
      async (_a, profile) => {
        await host.driver.close(profile);
        return { content: `Closed the browser for profile ${profile}.`, data: { profile } };
      },
    ),
  ];
}

export function browserToolProvider(host: BrowserToolsHost): ToolProvider {
  const list = browserTools(host);
  return { id: 'browser', tools: () => list };
}
