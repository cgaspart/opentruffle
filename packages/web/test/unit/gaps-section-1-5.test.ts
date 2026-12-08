import { describe, expect, it } from 'vitest';
import { ALLOWED_URI, isBrowserSignInHref, linkBrowserSignIn } from '../../src/lib/markdown.ts';
import {
  builtinToolIcon,
  parseIcon,
  signInLinkOf,
  toolCallKey,
  toolIconFor,
} from '../../src/views/convo/tool-icons.ts';
import { classifyHref } from '../../src/views/home/links.ts';
import { isSiteSkill, isUnofficial } from '../../src/views/settings/apps/provenance.ts';
import {
  normaliseSiteInput,
  profileForSite,
  signInStartUrl,
  validProfileName,
} from '../../src/views/settings/browser/model.ts';
import { itemPathTarget, reconnectRequest, withoutReconnect } from '../../src/views/settings/deep-link.ts';
import { settingsSearch } from '../../src/views/settings/route.tsx';
import { findSection } from '../../src/views/settings/sections.ts';
import { argumentSummary, skillSourceLabel, sortTools } from '../../src/views/settings/tools/model.ts';

// §1.5 gaps: A5 reconnect deep link, A10 tool icons, A13 tools screen, A16/A17 browser sign-in
// links and profiles, MISSING-1 site grants, MISSING-2 unofficial marking.

describe('A5: the sign-in card and push open a Settings route that reconnects', () => {
  // What packages/apps builds (appSettingsPath) for the card's navigate action and the push link.
  const href = '/settings/apps?id=dev.example.notes&reconnect=conn_1';

  it('is an in-app route to an existing section with reconnect in the search', () => {
    const t = classifyHref(href);
    expect(t).toEqual({
      kind: 'route',
      path: '/settings/apps',
      search: { id: 'dev.example.notes', reconnect: 'conn_1' },
      hash: '',
    });
    expect(findSection('apps')).toBeDefined();
    expect(settingsSearch.parse((t as { search: Record<string, string> }).search)).toEqual({
      id: 'dev.example.notes',
      reconnect: 'conn_1',
    });
  });

  it('reconnectRequest names the connection and the app', () => {
    const apps = [{ id: 'dev.example.notes', name: 'Notes' }];
    expect(reconnectRequest({ id: 'dev.example.notes', reconnect: 'conn_1' }, apps)).toEqual({
      connectionId: 'conn_1',
      appId: 'dev.example.notes',
      title: 'Notes',
    });
    expect(reconnectRequest({ reconnect: 'conn_1' }, undefined)).toEqual({
      connectionId: 'conn_1',
      appId: null,
      title: 'Reconnect account',
    });
    expect(reconnectRequest({ id: 'x' }, apps)).toBeNull();
    expect(reconnectRequest({ reconnect: '  ' }, apps)).toBeNull();
    expect(withoutReconnect({ id: 'a', reconnect: 'b', tab: 'c' })).toEqual({ id: 'a', tab: 'c' });
  });

  it('old /settings/<section>/<id> links become ?id=', () => {
    expect(itemPathTarget({ section: 'apps', item: 'dev.example.notes' }, { reconnect: 'conn_1' })).toEqual({
      section: 'apps',
      search: { reconnect: 'conn_1', id: 'dev.example.notes' },
    });
    expect(itemPathTarget({ section: 'apps', item: 'b' }, { id: 'a', tab: undefined })).toEqual({
      section: 'apps',
      search: { id: 'b' },
    });
  });
});

describe('A10: tool icons in the Convo trace', () => {
  const icons = {
    'gmail.work.search': 'EnvelopeSimple',
    gmail__work__search: 'EnvelopeSimple',
    'notes.me.find': 'https://mcp.example.com/find.png',
    'evil.x.y': 'javascript:alert(1)',
  };
  it('looks app tools up by app_call target or inlined name, built-ins by name', () => {
    expect(toolCallKey('app_call', { tool: 'gmail.work.search', args: {} })).toBe('gmail.work.search');
    expect(toolIconFor('app_call', { tool: 'gmail.work.search' }, icons)).toEqual({
      kind: 'phosphor',
      name: 'EnvelopeSimple',
    });
    expect(toolIconFor('gmail__work__search', {}, icons)).toEqual({ kind: 'phosphor', name: 'EnvelopeSimple' });
    expect(toolIconFor('app_call', { tool: 'notes.me.find' }, icons)).toEqual({
      kind: 'image',
      src: 'https://mcp.example.com/find.png',
    });
    expect(toolIconFor('browser_open', {}, icons)).toEqual({ kind: 'phosphor', name: 'Browser' });
    expect(toolIconFor('web_search', {}, undefined)).toEqual({ kind: 'phosphor', name: 'MagnifyingGlass' });
    // An unsafe icon falls back to the built-in mapping (app_call → PlugsConnected).
    expect(toolIconFor('app_call', { tool: 'evil.x.y' }, icons)).toEqual({ kind: 'phosphor', name: 'PlugsConnected' });
    expect(toolIconFor('mystery_tool', {}, icons)).toBeNull();
    expect(builtinToolIcon('memory_write')).toBe('Brain');
    expect(parseIcon('data:image/png;base64,AAAA')).toEqual({ kind: 'image', src: 'data:image/png;base64,AAAA' });
    expect(parseIcon('http://insecure.example.com/x.png')).toBeNull();
    expect(parseIcon('not an icon')).toBeNull();
  });
});

describe('A16/A17: the browser sign-in link in Convo', () => {
  it('keeps relative sign-in links and autolinks bare ones', () => {
    expect(ALLOWED_URI.test('/api/browser/vnc?profile=amc&url=https%3A%2F%2Fwww.amctheatres.com%2F')).toBe(true);
    expect(ALLOWED_URI.test('/api/browser/vnc')).toBe(true);
    expect(ALLOWED_URI.test('/api/browser/vncx')).toBe(false);
    expect(ALLOWED_URI.test('/api/system/reset')).toBe(false);
    expect(ALLOWED_URI.test('javascript:alert(1)')).toBe(false);
    expect(isBrowserSignInHref('/api/browser/vnc?profile=a')).toBe(true);
    expect(linkBrowserSignIn('Sign in here: /api/browser/vnc?profile=amc.')).toBe(
      'Sign in here: [Open the sign-in page](/api/browser/vnc?profile=amc).',
    );
    const linked = '[Sign in to AMC](/api/browser/vnc?profile=amc)';
    expect(linkBrowserSignIn(linked)).toBe(linked);
    const code = '```\n/api/browser/vnc?profile=amc\n```\nand `/api/browser/vnc?profile=amc`';
    expect(linkBrowserSignIn(code)).toBe(code);
    expect(linkBrowserSignIn('https://box.example.com/api/browser/vnc?profile=amc')).toBe(
      'https://box.example.com/api/browser/vnc?profile=amc',
    );
  });

  it('the trace offers the login_url of a browser_open result, never an outside link', () => {
    expect(signInLinkOf({ login_url: '/api/browser/vnc?profile=amc&url=x' })).toBe(
      '/api/browser/vnc?profile=amc&url=x',
    );
    expect(
      signInLinkOf({ login_url: 'https://box.example.com/api/browser/vnc?profile=a' }, 'https://box.example.com'),
    ).toBe('/api/browser/vnc?profile=a');
    expect(
      signInLinkOf({ login_url: 'https://evil.example.com/api/browser/vnc?profile=a' }, 'https://box.example.com'),
    ).toBeNull();
    expect(signInLinkOf({ login_url: '/api/system/reset' })).toBeNull();
    expect(signInLinkOf(null)).toBeNull();
  });
});

describe('Settings → Browser (A16, MISSING-1)', () => {
  it('normalises sites like the box and suggests profile names', () => {
    expect(normaliseSiteInput('https://www.AMCTheatres.com/movies')).toBe('amctheatres.com');
    expect(normaliseSiteInput('booking.com')).toBe('booking.com');
    expect(normaliseSiteInput('192.168.1.1')).toBeNull();
    expect(normaliseSiteInput('localhost')).toBeNull();
    expect(profileForSite('amctheatres.com')).toBe('amctheatres');
    expect(profileForSite('shop.example.co.uk')).toBe('example');
    expect(profileForSite('m.uber.com')).toBe('uber');
    expect(validProfileName('amc')).toBe(true);
    expect(validProfileName('Bad Name')).toBe(false);
    expect(signInStartUrl([{ site: 'amctheatres.com' }])).toBe('https://amctheatres.com/');
    expect(signInStartUrl([])).toBeUndefined();
  });

  it('Tools and Browser are Settings sections', () => {
    expect(findSection('tools')?.title).toBe('Tools');
    expect(findSection('browser')?.title).toBe('Browser');
  });
});

describe('Settings → Tools (A13)', () => {
  it('sorts, summarises arguments and labels skills', () => {
    expect(
      sortTools([
        { name: 'b', enabled: false },
        { name: 'c', enabled: true },
        { name: 'a', enabled: true },
      ]).map((t) => t.name),
    ).toEqual(['a', 'c', 'b']);
    expect(argumentSummary({ type: 'object' })).toBe('No arguments');
    expect(argumentSummary({ type: 'object', properties: { repo: {}, since: {} }, required: ['repo'] })).toBe(
      'Arguments: repo, since (optional)',
    );
    expect(skillSourceLabel({ source: 'bundled' })).toBe('Site skill');
    expect(skillSourceLabel({ source: 'installed', app_id: 'dev.x.led' })).toBe('From dev.x.led');
    expect(skillSourceLabel({ source: 'data' })).toBe('Added on this box');
  });
});

describe('MISSING-2: unofficial integrations', () => {
  it('reads the unofficial flag (or category); site skills are unofficial', () => {
    expect(isUnofficial({ unofficial: true, categories: [] })).toBe(true);
    expect(isUnofficial({ unofficial: false, categories: ['Unofficial'] })).toBe(false);
    // A core that predates the flag: the category decides.
    expect(isUnofficial({ categories: ['social', 'Unofficial'] })).toBe(true);
    expect(isUnofficial({ categories: ['finance'] })).toBe(false);
    expect(isUnofficial(undefined)).toBe(false);
    expect(isSiteSkill({ source: 'bundled' })).toBe(true);
    expect(isSiteSkill({ source: 'installed' })).toBe(false);
  });
});
