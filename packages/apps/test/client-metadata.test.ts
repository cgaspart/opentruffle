import { OtConfig } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AppsModule,
  appSettingsPath,
  CLIENT_METADATA_PATH,
  clientMetadataUrlFor,
  http,
  oauthResultPage,
  resolveClient,
  resolveClientMetadataUrl,
} from '../src/index.js';
import { apps, type Harness, harness } from './helpers.js';

// A6: the client ID metadata document (MCP 2026-07-28 auth) is published whenever the box has an
// https public URL that authorization servers on the internet can reach.

describe('clientMetadataUrlFor', () => {
  it('derives the document URL from a public https URL', () => {
    expect(clientMetadataUrlFor('https://box.example.com')).toBe(
      'https://box.example.com/api/oauth/client-metadata.json',
    );
    expect(clientMetadataUrlFor('https://box.example.com:8443/')).toBe(
      `https://box.example.com:8443${CLIENT_METADATA_PATH}`,
    );
    expect(clientMetadataUrlFor('https://example.org/ot/')).toBe(`https://example.org/ot${CLIENT_METADATA_PATH}`);
  });

  it('is off when authorization servers cannot reach the box', () => {
    for (const url of [
      undefined,
      '',
      'not a url',
      'http://box.example.com',
      'https://localhost',
      'https://127.0.0.1',
      'https://192.168.1.10',
      'https://[fd00::1]',
      'https://opentruffle.local:7443',
      'https://box.lan',
      'https://box.home.arpa',
      'https://box.tail1234.ts.net',
      'https://intranet',
      'https://user:pw@box.example.com',
      'https://box.example.com/?x=1',
    ]) {
      expect(clientMetadataUrlFor(url), String(url)).toBeNull();
    }
  });

  it('honours OT_OAUTH_CLIENT_METADATA_URL (off, or an explicit https URL such as a Funnel host)', () => {
    const funnel = 'https://box.tail1234.ts.net/api/oauth/client-metadata.json';
    expect(resolveClientMetadataUrl('https://box.tail1234.ts.net', { OT_OAUTH_CLIENT_METADATA_URL: funnel })).toBe(
      funnel,
    );
    expect(resolveClientMetadataUrl('https://box.example.com', { OT_OAUTH_CLIENT_METADATA_URL: 'off' })).toBeNull();
    // `on`: the owner says the tailnet name is reachable (Funnel); still https and not private.
    expect(resolveClientMetadataUrl('https://box.tail1234.ts.net', { OT_OAUTH_CLIENT_METADATA_URL: 'on' })).toBe(
      `https://box.tail1234.ts.net${CLIENT_METADATA_PATH}`,
    );
    expect(
      resolveClientMetadataUrl('https://box.tail1234.ts.net', { OT_OAUTH_CLIENT_METADATA_URL: 'auto' }),
    ).toBeNull();
    expect(resolveClientMetadataUrl('https://192.168.1.10', { OT_OAUTH_CLIENT_METADATA_URL: 'on' })).toBeNull();
    expect(resolveClientMetadataUrl(undefined, { OT_OAUTH_CLIENT_METADATA_URL: 'on' })).toBeNull();
    // A malformed override falls back to the derived URL.
    expect(resolveClientMetadataUrl('https://box.example.com', { OT_OAUTH_CLIENT_METADATA_URL: 'http://x' })).toBe(
      `https://box.example.com${CLIENT_METADATA_PATH}`,
    );
    expect(resolveClientMetadataUrl('https://box.example.com', {})).toBe(
      `https://box.example.com${CLIENT_METADATA_PATH}`,
    );
  });

  it('reads server.oauth_client_metadata from config; the environment wins over it', () => {
    const funnel = 'https://box.tail1234.ts.net/api/oauth/client-metadata.json';
    expect(resolveClientMetadataUrl('https://box.example.com', {}, 'off')).toBeNull();
    expect(resolveClientMetadataUrl('https://box.tail1234.ts.net', {}, 'on')).toBe(
      `https://box.tail1234.ts.net${CLIENT_METADATA_PATH}`,
    );
    expect(resolveClientMetadataUrl('https://box.tail1234.ts.net', {}, funnel)).toBe(funnel);
    expect(resolveClientMetadataUrl('https://box.tail1234.ts.net', {}, 'auto')).toBeNull();
    expect(
      resolveClientMetadataUrl('https://box.example.com', { OT_OAUTH_CLIENT_METADATA_URL: 'off' }, 'on'),
    ).toBeNull();
    expect(resolveClientMetadataUrl('https://box.example.com', { OT_OAUTH_CLIENT_METADATA_URL: '' }, 'off')).toBeNull();
  });
});

describe('the apps module publishes the document from server.public_url', () => {
  let h: Harness;
  let m: AppsModule | undefined;
  afterEach(async () => {
    await m?.close();
    h.cleanup();
  });

  const withPublicUrl = (publicUrl: string): Harness => ({
    ...h,
    config: OtConfig.parse({ ...h.config, server: { ...h.config.server, public_url: publicUrl } }),
  });

  it('serves GET /oauth/client-metadata.json and uses the document as the client id', async () => {
    h = harness();
    const hh = withPublicUrl('https://box.example.com');
    m = apps(hh);
    expect(m.runtime.clientMetadataUrl).toBe('https://box.example.com/api/oauth/client-metadata.json');
    const app = http({ ...hh, apps: m });
    const res = await app.request('/oauth/client-metadata.json');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      client_id: 'https://box.example.com/api/oauth/client-metadata.json',
      redirect_uris: ['https://box.example.com/api/oauth/callback'],
      token_endpoint_auth_method: 'none',
    });
    // An authorization server that supports client metadata documents gets it as client_id (no DCR).
    const client = await resolveClient(
      {
        issuer: 'https://as.example.com',
        token_endpoint: 'https://as.example.com/token',
        client_id_metadata_document_supported: true,
      },
      { redirectUri: m.runtime.redirectUri, clientName: 'opentruffle', clientMetadataUrl: m.runtime.clientMetadataUrl },
      { fetch: () => Promise.reject(new Error('no network expected')), now: () => 0, dev: false },
    );
    expect(client).toEqual({ client_id: 'https://box.example.com/api/oauth/client-metadata.json' });
  });

  it('stays off for a tailnet-only public URL', async () => {
    h = harness();
    m = apps(h);
    expect(m.runtime.clientMetadataUrl).toBeUndefined();
    expect((await http({ ...h, apps: m }).request('/oauth/client-metadata.json')).status).toBe(404);
  });

  it('stays off when turned off explicitly', () => {
    h = harness();
    m = apps(withPublicUrl('https://box.example.com'), { clientMetadataUrl: null });
    expect(m.runtime.clientMetadataUrl).toBeUndefined();
  });
});

describe('links back into the PWA (A5)', () => {
  it('point at a Settings route the PWA defines', () => {
    expect(appSettingsPath('dev.example.notes')).toBe('/settings/apps?id=dev.example.notes');
    expect(appSettingsPath('dev.example.notes', 'conn_1')).toBe('/settings/apps?id=dev.example.notes&reconnect=conn_1');
    expect(appSettingsPath('a&b', 'c d')).toBe('/settings/apps?id=a%26b&reconnect=c+d');
    const page = oauthResultPage(true, 'Connected.', 'dev.example.notes');
    expect(page).toContain('<a href="/settings/apps?id=dev.example.notes">Back to opentruffle</a>');
    expect(oauthResultPage(false, 'No.')).toContain('<a href="/settings/apps">');
  });
});
