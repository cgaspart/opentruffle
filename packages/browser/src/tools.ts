import {
  BUILTIN_TOOL_ARGS,
  type JSONSchema,
  type Tool,
  type ToolCtx,
  type ToolProvider,
  type ToolResult,
} from '@opentruffle/shared';
import { z } from 'zod';
import type { StoredAttachment } from './attachments.js';
import {
  type BrowserDriver,
  BrowserError,
  DEFAULT_PROFILE,
  normaliseRef,
  type PageInfo,
  type RefInfo,
} from './driver.js';
import { checkUrlResolved, type HostLookup } from './urls.js';

// ---------------------------------------------------------------------------
// browser_open / snapshot / click / type / select / screenshot / close (§4.2, provider 'browser').
//
// Permissions (§4.3, §4.10 "purchases and submissions are classed as destructive writes"): open,
// snapshot, screenshot and close are read-only. click, type and select classify each call
// (`Tool.classify`, which the agent's permission gate uses in place of the static annotations):
// elements named like a purchase/payment are ALWAYS payments (approval) regardless of role
// (including `<a role="link">Buy now</a>`); clicks on other links, tabs, options and navigation
// controls, plain fills and selects are non-destructive writes; submits (`browser_type` with
// `submit`) and button clicks are destructive. An element the latest snapshot does not describe
// is treated as a button. The static annotation stays `destructiveHint: true`: it is what a
// consumer without the per-call hook sees, and the conservative reading of what any call can do.
// ---------------------------------------------------------------------------

/** Characters of a snapshot returned to the model. */
export const SNAPSHOT_CHARS = 30_000;

/** `{{secret:<key>}}` in browser_type text is replaced from the profile's vault record. */
export const SECRET_PLACEHOLDER = /\{\{secret:([A-Za-z0-9_.-]{1,64})\}\}/g;

/** Snapshot roles a stored credential may be typed into (never searchbox/combobox/etc.). */
export const SECRET_FIELD_ROLES: ReadonlySet<string> = new Set(['textbox']);

/**
 * Accessible field names that clearly are NOT credential fields (search boxes, public comments,
 * chat messages, etc.): stored credentials must never be typed into them.
 */
const NON_SECRET_FIELD_NAME =
  /\b(search|query|find|filter|comment|message|chat|post|reply|bio|status|tweet|note|feedback|review|description|subject|caption)\b/i;

/**
 * Accessible names of elements that buy, book, pay, trade or move money (§4.3 payments →
 * approval). It covers the final buttons the bundled site skills name ("Request", "Complete
 * booking", "Submit", "Sell", "Transfer"). It is a name heuristic, not a guarantee: a control with
 * no accessible name, or one named otherwise, is an ordinary destructive write.
 */
export const PAYMENT_NAME =
  /\b(buy|sell|trade|order|pay|payment|checkout|check out|purchase|place|confirm|book|booking|reserve|request|submit|subscribe|donate|tip|transfer|withdraw|deposit)\b/i;

/** Click targets that navigate or change a control, never submit (unless named like a payment). */
const NAVIGATION_ROLES: ReadonlySet<string> = new Set([
  'link',
  'tab',
  'option',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem',
  'checkbox',
  'radio',
  'switch',
  'combobox',
  'textbox',
  'searchbox',
  'listbox',
  'spinbutton',
  'slider',
  'row',
  'cell',
  'gridcell',
  'heading',
  'img',
  'paragraph',
  'text',
  'statictext',
]);

export type BrowserAnnotations = Tool['annotations'];

/**
 * Per-call annotations of a browser tool call. `ref` is what the latest snapshot said about the
 * element the call targets (unknown → treated as a button). Payment names take precedence over
 * navigation roles so `<a role="link">Buy now</a>` always triggers payment approval.
 */
export function classifyBrowserCall(name: string, args: unknown, ref?: RefInfo): BrowserAnnotations {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  switch (name) {
    case 'browser_type':
      return a.submit === true
        ? { readOnlyHint: false, destructiveHint: true }
        : { readOnlyHint: false, destructiveHint: false };
    case 'browser_select':
      return { readOnlyHint: false, destructiveHint: false };
    case 'browser_click': {
      if (PAYMENT_NAME.test(ref?.name ?? '')) {
        return { readOnlyHint: false, destructiveHint: true, payment: true };
      }
      const role = ref?.role?.toLowerCase();
      if (role && NAVIGATION_ROLES.has(role)) return { readOnlyHint: false, destructiveHint: false };
      return { readOnlyHint: false, destructiveHint: true };
    }
    default:
      return { readOnlyHint: true };
  }
}

/** A browser tool; every one classifies its calls (see the note at the top of this file). */
export type BrowserTool = Tool & { classify(args: unknown): BrowserAnnotations };

export interface BrowserToolProvider extends ToolProvider {
  /** Drop cached snapshot refs and remembered secrets when a profile is deleted. */
  forgetProfile(profile: string): void;
}

/**
 * The vault record `browser.<profile>` behind `{{secret:key}}`: the sites it belongs to plus the
 * values, e.g. `{ "origins": ["https://www.amctheatres.com"], "username": "…", "password": "…" }`.
 * An entry of `origins` is an origin (exact match) or a bare host (https on it and its subdomains).
 */
export interface BrowserCredentials {
  origins: string[];
  values: Record<string, string>;
}

export function parseCredentials(rec: Record<string, unknown> | null): BrowserCredentials | null {
  if (!rec) return null;
  const raw = rec.origins ?? rec.origin;
  const origins = (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []).filter(
    (o): o is string => typeof o === 'string' && o.trim() !== '',
  );
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec))
    if (k !== 'origins' && k !== 'origin' && typeof v === 'string') values[k] = v;
  return { origins, values };
}

export interface BrowserToolsHost {
  driver: BrowserDriver;
  airgap(): boolean;
  /** The noVNC sign-in page for a profile (optionally opening `url`). */
  loginUrl(profile: string, url?: string): string;
  saveScreenshot(png: Buffer, page: PageInfo & { profile: string }): StoredAttachment | Promise<StoredAttachment>;
  /** The vault record `browser.<profile>` (see BrowserCredentials). */
  secrets(profile: string): Promise<Record<string, unknown> | null>;
  /** Host name resolution for the URL check (default: dns.lookup). */
  lookup?: HostLookup;
  /**
   * Per-site navigation grants (see site-grants.ts): null when a page of `url` may be shown in
   * this profile, else why not. Absent: every site may be shown.
   */
  access?(profile: string, url: string): string | null;
}

/** Shortest secret redacted from snapshots (shorter strings would blank out ordinary text). */
const MIN_REDACTED = 3;
const MAX_REMEMBERED_SECRETS = 32;
const MAX_TRACKED_PROFILES = 64;
const MAX_REFS_PER_PROFILE = 2000;

const jsonSchemaOf = (s: z.ZodType): JSONSchema => {
  const { $schema: _drop, ...rest } = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as Record<
    string,
    unknown
  >;
  return rest;
};

/** The host of a URL for link text ("www.amctheatres.com"), or "the site". */
function hostLabel(url: string): string {
  try {
    return new URL(url).hostname || 'the site';
  } catch {
    return 'the site';
  }
}

const PROFILE_HELP =
  'profile: the persistent browser profile (one per site or account, e.g. "amc"; default "default"); its sign-ins persist.';

function createBrowserToolsWithState(host: BrowserToolsHost): {
  tools: BrowserTool[];
  forgetProfile(profile: string): void;
} {
  const A = BUILTIN_TOOL_ARGS;
  /** Per profile: what the latest snapshot said about each ref (LRU-bounded). */
  const refsByProfile = new Map<string, Record<string, RefInfo>>();
  /** Per profile: secret values typed into the page, kept out of snapshots, URLs, titles and errors. */
  const typedSecrets = new Map<string, Set<string>>();

  const touchMap = <V>(map: Map<string, V>, key: string, value: V) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_TRACKED_PROFILES) {
      map.delete(map.keys().next().value!);
    }
  };

  const setRefs = (profile: string, refs: Record<string, RefInfo>) => {
    const entries = Object.entries(refs);
    const bounded =
      entries.length > MAX_REFS_PER_PROFILE ? Object.fromEntries(entries.slice(0, MAX_REFS_PER_PROFILE)) : refs;
    touchMap(refsByProfile, profile, bounded);
  };

  const profileOf = (args: unknown) => {
    const p =
      (args && typeof args === 'object' ? (args as { profile?: unknown }).profile : undefined) ?? DEFAULT_PROFILE;
    return (typeof p === 'string' ? p.trim() : '') || DEFAULT_PROFILE;
  };
  const refInfo = (profile: string, ref: unknown): RefInfo | undefined => {
    try {
      const refs = refsByProfile.get(profile);
      const at = normaliseRef(ref);
      return refs?.[at.slice(1)] ?? refs?.[at];
    } catch {
      return undefined;
    }
  };
  const redact = (profile: string, text: string) => {
    const secrets = typedSecrets.get(profile);
    if (!secrets?.size || !text) return text;
    let out = text;
    for (const v of [...secrets].sort((x, y) => y.length - x.length)) out = out.split(v).join('••••••');
    return out;
  };
  const rememberSecret = (profile: string, value: string) => {
    if (value.length < MIN_REDACTED) return;
    const set = typedSecrets.get(profile) ?? new Set<string>();
    set.add(value);
    while (set.size > MAX_REMEMBERED_SECRETS) set.delete(set.values().next().value!);
    touchMap(typedSecrets, profile, set);
  };
  const where = (p: PageInfo, profile: string) => redact(profile, `${p.title || '(untitled)'} — ${p.url}`);
  const failure = (err: unknown, profile: string): ToolResult => {
    if (err instanceof BrowserError) {
      const hint =
        err.code === 'stale_ref' || err.code === 'not_found'
          ? ' Take a new browser_snapshot and use a ref from it.'
          : err.code === 'covered'
            ? ' Something covers the element (a banner or dialog): snapshot, close it, then retry.'
            : err.code === 'unavailable'
              ? ' The browser service is not running.'
              : err.code === 'forbidden'
                ? ' Open the site the credentials belong to first.'
                : '';
      return {
        content: redact(profile, `Browser (${profile}): ${err.message}.${hint}`.replace(/\.\./g, '.')),
        isError: true,
      };
    }
    return { content: redact(profile, `Browser (${profile}) failed: ${(err as Error).message}`), isError: true };
  };

  /** A page the user has not granted for a signed-in profile: report it without its content. */
  const denied = (profile: string, url: string): ToolResult | null => {
    const reason = host.access?.(profile, url) ?? null;
    return reason ? { content: reason, isError: true, data: { profile, blocked: true } } : null;
  };

  /** Reset a tab to about:blank and drop cached refs when navigation lands on a denied site. */
  const resetDeniedTab = async (profile: string, signal?: AbortSignal) => {
    refsByProfile.delete(profile);
    await host.driver.open(profile, 'about:blank', signal ? { signal } : {}).catch(() => {});
  };

  /**
   * Pre-action grant check for signed-in profiles: verifies the current page URL BEFORE
   * running click/type/select/screenshot so a revoked grant or JS redirect cannot be driven.
   * For anonymous (unsigned-in) profiles, `host.access(profile, '')` returns null with zero overhead.
   */
  const ensureCurrentPageAllowed = async (profile: string): Promise<ToolResult | null> => {
    if (!host.access || host.access(profile, '') === null) return null;
    const st = await host.driver.status(profile);
    const blocked = denied(profile, st.url ?? '');
    if (blocked) refsByProfile.delete(profile);
    return blocked;
  };

  const tool = <S extends z.ZodType>(
    name: string,
    description: string,
    schema: S,
    annotations: Tool['annotations'],
    fn: (args: z.infer<S>, profile: string, ctx: ToolCtx) => Promise<ToolResult>,
  ): BrowserTool => ({
    name,
    description,
    inputSchema: jsonSchemaOf(schema),
    annotations,
    classify: (args) =>
      classifyBrowserCall(
        name,
        args,
        args && typeof args === 'object' ? refInfo(profileOf(args), (args as { ref?: unknown }).ref) : undefined,
      ),
    async execute(raw, ctx) {
      const p = schema.safeParse(raw);
      if (!p.success) return { content: `Invalid arguments: ${z.prettifyError(p.error)}`, isError: true };
      const profile = profileOf(p.data);
      try {
        return await fn(p.data, profile, ctx);
      } catch (err) {
        return failure(err, profile);
      }
    },
  });
  const READ = { readOnlyHint: true };
  const WRITE = { readOnlyHint: false, destructiveHint: true };
  const signalOf = (ctx: ToolCtx) => (ctx?.signal ? { signal: ctx.signal } : {});

  const tools: BrowserTool[] = [
    tool(
      'browser_open',
      `Open a web page in the local browser. ${PROFILE_HELP} Then read it with browser_snapshot. If the site needs the user to sign in, give them the returned login_url.`,
      A.browser_open,
      READ,
      async (a, profile, ctx) => {
        const url = await checkUrlResolved(a.url, {
          airgap: host.airgap(),
          ...(host.lookup ? { lookup: host.lookup } : {}),
        });
        const before = denied(profile, url.href);
        if (before) return before;
        refsByProfile.delete(profile);
        const page = await host.driver.open(profile, url.href, signalOf(ctx));
        const after = denied(profile, page.url || url.href);
        if (after) {
          await resetDeniedTab(profile, ctx?.signal);
          return after;
        }
        const safeUrl = redact(profile, page.url);
        const safeTitle = redact(profile, page.title);
        const login_url = redact(profile, host.loginUrl(profile, page.url || url.href));
        const site = hostLabel(page.url || url.href);
        return {
          content: `Opened ${where(page, profile)} (profile ${profile}). Read it with browser_snapshot. If the site asks the user to sign in, send them this Markdown link to sign in themselves: [Sign in to ${site}](${login_url})`,
          data: { url: safeUrl, title: safeTitle, profile, login_url },
        };
      },
    ),
    tool(
      'browser_snapshot',
      `Read the current page as an accessibility tree; elements carry refs like [ref=e12] for browser_click/type/select. Refs expire when the page changes. ${PROFILE_HELP}`,
      A.browser_snapshot,
      READ,
      async (_a, profile, ctx) => {
        const s = await host.driver.snapshot(profile, signalOf(ctx));
        const blocked = denied(profile, s.url);
        if (blocked) {
          await resetDeniedTab(profile, ctx?.signal);
          return blocked;
        }
        setRefs(profile, s.refs);
        const full = redact(profile, s.text);
        const text = full.length > SNAPSHOT_CHARS ? `${full.slice(0, SNAPSHOT_CHARS)}\n… (truncated)` : full;
        return {
          content: `Page: ${where(s, profile)}\n\n${text || '(empty page)'}`,
          data: {
            url: redact(profile, s.url),
            title: redact(profile, s.title),
            profile,
            refs: Object.keys(s.refs).length,
          },
        };
      },
    ),
    tool(
      'browser_click',
      `Click an element by its snapshot ref (e.g. "e12"). Can submit forms or confirm purchases, so it may need the user's approval. ${PROFILE_HELP}`,
      A.browser_click,
      WRITE,
      async (a, profile, ctx) => {
        const pre = await ensureCurrentPageAllowed(profile);
        if (pre) return pre;
        const page = await host.driver.click(profile, a.ref, signalOf(ctx));
        const blocked = denied(profile, page.url);
        if (blocked) {
          await resetDeniedTab(profile, ctx?.signal);
          return blocked;
        }
        return {
          content: `Clicked ${a.ref}. Now on ${where(page, profile)}. Take a new snapshot before using refs again.`,
          data: { url: redact(profile, page.url), title: redact(profile, page.title), profile },
        };
      },
    ),
    tool(
      'browser_type',
      `Replace the text of a field (snapshot ref) and optionally press Enter (submit). {{secret:<key>}} inserts a credential the user stored for this profile without revealing it. ${PROFILE_HELP}`,
      A.browser_type,
      WRITE,
      async (a, profile, ctx) => {
        const pre = await ensureCurrentPageAllowed(profile);
        if (pre) return pre;
        let text = a.text;
        const keys = [...a.text.matchAll(SECRET_PLACEHOLDER)].map((m) => m[1]!);
        let allowedOrigins: string[] | undefined;
        const used: string[] = [];
        if (keys.length) {
          const creds = parseCredentials(await host.secrets(profile));
          const missing = keys.filter((k) => creds?.values[k] === undefined);
          if (!creds || missing.length) {
            return {
              content: `No stored credential ${missing.map((k) => `"${k}"`).join(', ')} for profile ${profile}. Ask the user to sign in through the login link instead.`,
              isError: true,
            };
          }
          if (!creds.origins.length) {
            return {
              content: `The stored credentials of profile ${profile} are not tied to a site, so they are not used. Ask the user to add the site to them, or to sign in through the login link: ${host.loginUrl(profile)}`,
              isError: true,
            };
          }
          const target = refInfo(profile, a.ref);
          if (!target) {
            return {
              content: `Take a browser_snapshot first: stored credentials are only typed into a field the latest snapshot shows.`,
              isError: true,
            };
          }
          if (!SECRET_FIELD_ROLES.has((target.role ?? '').toLowerCase())) {
            return {
              content: `${a.ref} is a ${target.role ?? 'element'}, not a text field: stored credentials are only typed into text fields.`,
              isError: true,
            };
          }
          if (NON_SECRET_FIELD_NAME.test(target.name ?? '')) {
            return {
              content: `${a.ref} ("${target.name}") is not a credential field: stored credentials cannot be typed into search, comment or message fields.`,
              isError: true,
            };
          }
          allowedOrigins = creds.origins;
          text = a.text.replace(SECRET_PLACEHOLDER, (_m, k: string) => {
            used.push(creds.values[k]!);
            return creds.values[k]!;
          });
          // Remember secrets BEFORE invoking the driver so even a timeout/error leaves them redacted.
          for (const v of used) rememberSecret(profile, v);
        }
        const page = await host.driver.type(profile, a.ref, text, {
          submit: a.submit === true,
          ...(allowedOrigins ? { allowedOrigins } : {}),
          ...signalOf(ctx),
        });
        const blocked = denied(profile, page.url);
        if (blocked) {
          await resetDeniedTab(profile, ctx?.signal);
          return blocked;
        }
        return {
          content: `Typed into ${a.ref}${a.submit ? ' and pressed Enter' : ''}. Now on ${where(page, profile)}. Take a new snapshot before using refs again.`,
          data: { url: redact(profile, page.url), title: redact(profile, page.title), profile },
        };
      },
    ),
    tool(
      'browser_select',
      `Choose an option of a dropdown (snapshot ref) by its value or visible label. ${PROFILE_HELP}`,
      A.browser_select,
      WRITE,
      async (a, profile, ctx) => {
        const pre = await ensureCurrentPageAllowed(profile);
        if (pre) return pre;
        const r = await host.driver.select(profile, a.ref, a.value, signalOf(ctx));
        const blocked = denied(profile, r.url);
        if (blocked) {
          await resetDeniedTab(profile, ctx?.signal);
          return blocked;
        }
        return {
          content: `Selected ${r.selected.join(', ') || a.value} in ${a.ref}. Now on ${where(r, profile)}.`,
          data: { url: redact(profile, r.url), title: redact(profile, r.title), selected: r.selected, profile },
        };
      },
    ),
    tool(
      'browser_screenshot',
      `Take a PNG screenshot of the current page (full_page for the whole page); it is saved as an attachment the user can see. ${PROFILE_HELP}`,
      A.browser_screenshot,
      READ,
      async (a, profile, ctx) => {
        const pre = await ensureCurrentPageAllowed(profile);
        if (pre) return pre;
        const shot = await host.driver.screenshot(profile, { fullPage: a.full_page === true, ...signalOf(ctx) });
        const blocked = denied(profile, shot.url);
        if (blocked) {
          await resetDeniedTab(profile, ctx?.signal);
          return blocked;
        }
        const safeUrl = redact(profile, shot.url);
        const safeTitle = redact(profile, shot.title);
        const att = await host.saveScreenshot(shot.png, { url: safeUrl, title: safeTitle, profile });
        return {
          content: `Screenshot of ${where(shot, profile)} saved as attachment ${att.id} (PNG, ${Math.ceil(att.bytes / 1024)} KB).`,
          data: { attachment_id: att.id, mime: att.mime, url: safeUrl, title: safeTitle, profile },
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
        refsByProfile.delete(profile);
        return { content: `Closed the browser for profile ${profile}.`, data: { profile } };
      },
    ),
  ];

  return {
    tools,
    forgetProfile(profile: string) {
      refsByProfile.delete(profile);
      typedSecrets.delete(profile);
    },
  };
}

export function browserTools(host: BrowserToolsHost): BrowserTool[] {
  return createBrowserToolsWithState(host).tools;
}

export function browserToolProvider(host: BrowserToolsHost): BrowserToolProvider {
  const { tools, forgetProfile } = createBrowserToolsWithState(host);
  return { id: 'browser', tools: () => tools, forgetProfile };
}
