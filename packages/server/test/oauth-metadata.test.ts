import { afterEach, describe, expect, it } from 'vitest';
import { type Booted, boot } from './helpers.js';

// A6: authorization servers fetch the client ID metadata document anonymously, through the
// server's auth layer, whenever server.public_url is an internet-reachable https URL.

describe('OAuth client ID metadata document over HTTP', { timeout: 60_000 }, () => {
  let b: Booted | undefined;
  afterEach(async () => {
    await b?.close();
    b = undefined;
  });

  it('is public when server.public_url publishes it', async () => {
    b = await boot({ config: { server: { host: '127.0.0.1', port: 0, public_url: 'https://box.example.com' } } });
    const res = await fetch(`${b.url}/api/oauth/client-metadata.json`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      client_id: 'https://box.example.com/api/oauth/client-metadata.json',
      redirect_uris: ['https://box.example.com/api/oauth/callback'],
      token_endpoint_auth_method: 'none',
    });
    expect((await fetch(`${b.url}/api/oauth/client-metadata.json`, { method: 'HEAD' })).status).toBe(200);
    // Only the document is public: other package extras still need a session.
    expect((await fetch(`${b.url}/api/browser/profiles`)).status).toBe(401);
  });

  it('answers 404 (not 401) when no document is published', async () => {
    b = await boot({ start: { clientMetadataUrl: null } });
    expect((await fetch(`${b.url}/api/oauth/client-metadata.json`)).status).toBe(404);
  });
});
