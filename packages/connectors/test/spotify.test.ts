import { PlayerCardData } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { toSpotifyUri } from '../src/spotify/api.js';
import { SPOTIFY_SCOPES, type SpotifyPlayerData, spotify, spotifyCycle } from '../src/spotify/index.js';
import { fakeConn, fakeFetch, fakeSink, fixtureJson, json, on, run } from './helpers.js';

const API = 'api.spotify.com';

function setup(routes: Parameters<typeof fakeFetch> = [], secrets: Record<string, string> = { access_token: 'sp' }) {
  const f = fakeFetch(...routes);
  const conn = fakeConn({ appId: 'dev.opentruffle.spotify', secrets, fetch: f });
  return { f, conn, tools: spotify.foreground!(conn) };
}

describe('Spotify manifest', () => {
  it('signs in with PKCE against accounts.spotify.com after asking for the client id', () => {
    const steps = spotify.manifest.install_steps ?? [];
    expect(steps.map((s) => s.type)).toEqual(['text', 'oauth', 'welcome']);
    expect(steps[0]).toMatchObject({ id: 'client_id' });
    expect(new RegExp((steps[0] as { validator: string }).validator).test('0123456789abcdef0123456789abcdef')).toBe(
      true,
    );
    expect(steps[1]).toMatchObject({
      pkce: true,
      provider: {
        authorize_url: 'https://accounts.spotify.com/authorize',
        token_url: 'https://accounts.spotify.com/api/token',
        scopes: SPOTIFY_SCOPES,
      },
    });
    expect(spotify.background?.defaultSchedule).toEqual({ kind: 'interval', every: '1h' });
  });

  it('accepts URIs, open.spotify.com links and bare ids', () => {
    expect(toSpotifyUri('spotify:album:abc')).toBe('spotify:album:abc');
    expect(toSpotifyUri('https://open.spotify.com/intl-de/track/4u7EnebtmKWzUH433cf5Qv?si=x')).toBe(
      'spotify:track:4u7EnebtmKWzUH433cf5Qv',
    );
    expect(toSpotifyUri('4u7EnebtmKWzUH433cf5Qv')).toBe('spotify:track:4u7EnebtmKWzUH433cf5Qv');
    expect(toSpotifyUri('37i9dQZF1DXcBWIGoYBM5M', 'playlist')).toBe('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M');
  });
});

describe('Spotify tools', () => {
  it('now playing returns the player card', async () => {
    const { f, tools } = setup([on('GET', `${API}/v1/me/player`, () => json(fixtureJson('spotify-player.json')))]);
    const r = await run(tools, 'spotify_now_playing');
    expect(r.content).toBe(
      'Playing: Bohemian Rhapsody — Queen (A Night At The Opera) at 1:01 of 5:54 on Kitchen speaker. spotify:track:4u7EnebtmKWzUH433cf5Qv',
    );
    expect(r.data as SpotifyPlayerData).toEqual({
      provider: 'spotify',
      track: 'Bohemian Rhapsody',
      artist: 'Queen',
      album: 'A Night At The Opera',
      art_url: 'https://i.scdn.co/image/large.jpg',
      is_playing: true,
      progress_ms: 61000,
      duration_ms: 354320,
      device: 'Kitchen speaker',
      uri: 'spotify:track:4u7EnebtmKWzUH433cf5Qv',
      spotify: {
        item_type: 'track',
        url: 'https://open.spotify.com/track/4u7EnebtmKWzUH433cf5Qv',
        device_id: 'dev-kitchen',
        device_type: 'Speaker',
        volume_percent: 35,
      },
    });
    // The shared player-card contract accepts it as-is (live player cards poll this tool).
    const { spotify: _extra, ...shared } = r.data as SpotifyPlayerData;
    expect(PlayerCardData.parse(r.data)).toEqual(shared);
    expect(f.calls[0]!.headers.authorization).toBe('Bearer sp');
    expect(f.calls[0]!.url.searchParams.get('additional_types')).toBe('track,episode');
  });

  it('now playing handles 204 (nothing playing)', async () => {
    const { tools } = setup([on('GET', `${API}/v1/me/player`, () => new Response(null, { status: 204 }))]);
    const r = await run(tools, 'spotify_now_playing');
    expect(r.content).toBe('Nothing is playing on Spotify.');
    expect(PlayerCardData.parse(r.data)).toEqual({ provider: 'spotify', track: '', is_playing: false });
  });

  it('a revoked refresh token counts as an auth failure (A5)', async () => {
    const { conn, tools, f } = setup();
    conn.secret = async () => {
      throw Object.assign(new Error('refresh token revoked'), { name: 'OAuthError', code: 'invalid_grant' });
    };
    const r = await run(tools, 'spotify_now_playing');
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/reconnect it in Settings/);
    expect(conn.authFailures).toEqual(['sign-in expired: refresh token revoked']);
    expect(f.calls).toHaveLength(0);
  });

  it('search lists results with URIs (skipping null playlists)', async () => {
    const { f, tools } = setup([
      on('GET', `${API}/v1/search`, (req) =>
        req.url.searchParams.get('type') === 'playlist'
          ? json({
              playlists: {
                items: [
                  null,
                  {
                    id: 'p1',
                    name: 'Focus',
                    uri: 'spotify:playlist:p1',
                    owner: { display_name: 'Spotify' },
                    tracks: { total: 80 },
                  },
                ],
                next: null,
              },
            })
          : json({ tracks: { items: [fixtureJson<{ item: unknown }>('spotify-player.json').item], next: null } }),
      ),
    ]);
    const tracks = await run(tools, 'spotify_search', { query: 'bohemian' });
    expect(tracks.content).toBe(
      '1. Bohemian Rhapsody — Queen (A Night At The Opera, 5:54) spotify:track:4u7EnebtmKWzUH433cf5Qv',
    );
    expect(f.calls[0]!.url.searchParams.get('limit')).toBe('8');
    const lists = await run(tools, 'spotify_search', { query: 'focus', type: 'playlist' });
    expect(lists.content).toBe('1. Focus by Spotify (80 items) spotify:playlist:p1');
  });

  it('play sends uris for tracks and context_uri for albums', async () => {
    const bodies: unknown[] = [];
    const { f, tools } = setup([
      on('PUT', `${API}/v1/me/player/play`, (req) => {
        bodies.push(req.body ? JSON.parse(req.body) : null);
        return new Response(null, { status: 204 });
      }),
    ]);
    expect(
      (await run(tools, 'spotify_play', { uri: 'https://open.spotify.com/track/4u7EnebtmKWzUH433cf5Qv' })).content,
    ).toBe('Playing spotify:track:4u7EnebtmKWzUH433cf5Qv.');
    await run(tools, 'spotify_play', { uri: 'spotify:album:1weenld61qoidwYuZ1GESA', device_id: 'dev-2' });
    expect((await run(tools, 'spotify_play', {})).content).toBe('Resumed playback.');
    expect(bodies).toEqual([
      { uris: ['spotify:track:4u7EnebtmKWzUH433cf5Qv'] },
      { context_uri: 'spotify:album:1weenld61qoidwYuZ1GESA' },
      null,
    ]);
    expect(f.calls[1]!.url.searchParams.get('device_id')).toBe('dev-2');
  });

  it('explains player errors (no active device, not Premium)', async () => {
    const { tools } = setup([
      on('PUT', `${API}/v1/me/player/pause`, () =>
        json(
          {
            error: {
              status: 404,
              message: 'Player command failed: No active device found',
              reason: 'NO_ACTIVE_DEVICE',
            },
          },
          404,
        ),
      ),
      on('POST', `${API}/v1/me/player/next`, () =>
        json(
          { error: { status: 403, message: 'Player command failed: Premium required', reason: 'PREMIUM_REQUIRED' } },
          403,
        ),
      ),
    ]);
    const pause = await run(tools, 'spotify_pause');
    expect(pause).toMatchObject({ isError: true });
    expect(pause.content).toMatch(/No active Spotify device/);
    const skip = await run(tools, 'spotify_skip', { direction: 'next' });
    expect(skip.content).toMatch(/needs Premium/);
  });

  it('queues, sets volume, lists and transfers devices', async () => {
    const { f, tools } = setup([
      on('POST', `${API}/v1/me/player/queue`, () => new Response(null, { status: 204 })),
      on('PUT', `${API}/v1/me/player/volume`, () => new Response(null, { status: 204 })),
      on('PUT', `${API}/v1/me/player`, () => new Response(null, { status: 204 })),
      on('GET', `${API}/v1/me/player/devices`, () =>
        json({
          devices: [
            { id: 'd1', name: 'Phone', type: 'Smartphone', is_active: false, volume_percent: 80 },
            { id: 'd2', name: 'Office', type: 'Computer', is_active: true, volume_percent: null },
          ],
        }),
      ),
    ]);
    expect((await run(tools, 'spotify_queue', { uri: 'spotify:track:abc' })).content).toBe('Queued spotify:track:abc.');
    expect(f.calls[0]!.url.searchParams.get('uri')).toBe('spotify:track:abc');
    expect((await run(tools, 'spotify_volume', { percent: 30 })).content).toBe('Volume set to 30%.');
    expect((await run(tools, 'spotify_volume', { percent: 130 })).isError).toBe(true);
    expect((await run(tools, 'spotify_devices')).content).toBe(
      'Phone (Smartphone) volume 80% id=d1\nOffice (Computer) [active] id=d2',
    );
    await run(tools, 'spotify_transfer', { device_id: 'd1' });
    expect(JSON.parse(f.calls.at(-1)!.body!)).toEqual({ device_ids: ['d1'], play: true });
  });

  it('adds to playlists, falling back to the /tracks path', async () => {
    const { f, tools } = setup([
      on('POST', `${API}/v1/playlists/p1/items`, () => json({ error: { status: 404, message: 'Not found' } }, 404)),
      on('POST', `${API}/v1/playlists/p1/tracks`, () => json({ snapshot_id: 's' }, 201)),
    ]);
    const r = await run(tools, 'spotify_playlist_add', {
      playlist_id: 'https://open.spotify.com/playlist/p1',
      uris: ['4u7EnebtmKWzUH433cf5Qv'],
    });
    expect(r.content).toBe('Added 1 item to playlist p1.');
    expect(JSON.parse(f.calls[1]!.body!)).toEqual({ uris: ['spotify:track:4u7EnebtmKWzUH433cf5Qv'] });
  });

  it('a 401 counts as an auth failure; a missing token asks to reconnect', async () => {
    const { conn, tools } = setup([
      on('GET', `${API}/v1/me/player/devices`, () =>
        json({ error: { status: 401, message: 'The access token expired' } }, 401),
      ),
    ]);
    const r = await run(tools, 'spotify_devices');
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/rejected the stored credentials/);
    expect(conn.authFailures).toEqual(['Spotify answered 401: The access token expired']);
    const none = setup([], {});
    expect((await run(none.tools, 'spotify_devices')).content).toMatch(/missing access_token/);
  });

  it('rejects path-traversal playlist_id values (HI-5)', async () => {
    const { tools, f } = setup([]);
    expect((await run(tools, 'spotify_playlist_add', { playlist_id: '..', uris: ['spotify:track:abc'] })).isError).toBe(
      true,
    );
    expect(
      (await run(tools, 'spotify_playlist_add', { playlist_id: '../me', uris: ['spotify:track:abc'] })).isError,
    ).toBe(true);
    expect(f.calls).toHaveLength(0);
  });
});

describe('Spotify listening cycle', () => {
  it('summarises new plays in one low-priority item and advances the cursor', async () => {
    const f = fakeFetch(
      on('GET', `${API}/v1/me/player/recently-played`, () => json(fixtureJson('spotify-recent.json'))),
    );
    const conn = fakeConn({
      appId: 'dev.opentruffle.spotify',
      secrets: { access_token: 'sp' },
      fetch: f,
      cursor: String(Date.parse('2026-12-08T09:10:00.000Z')),
    });
    const sink = fakeSink();
    const r = await spotifyCycle(conn, sink, new AbortController().signal);
    const last = Date.parse('2026-12-08T09:30:00.000Z');
    expect(r).toEqual({ items: 1, cursor: String(last) });
    expect(f.calls[0]!.url.searchParams.get('after')).toBe(String(Date.parse('2026-12-08T09:10:00.000Z')));
    const item = sink.items[0]!;
    expect(item).toMatchObject({ priority: 'low', external_id: `spotify:recent:${last}`, occurred_at: last });
    expect(item.content).toBe(
      [
        'Listened to 2 tracks on Spotify between 2026-12-08 09:20 and 2026-12-08 09:30 UTC.',
        'Top artists: Erik Satie, Claude Debussy.',
        '- 09:20 Gymnopédie No. 1 — Erik Satie (Gymnopédies)',
        '- 09:30 Clair de Lune — Claude Debussy (Suite bergamasque)',
      ].join('\n'),
    );
    expect(item.uris).toEqual(['https://open.spotify.com/track/t2', 'https://open.spotify.com/track/t3']);
  });

  it('submits nothing without new plays and flags auth failures', async () => {
    const empty = fakeConn({
      secrets: { access_token: 'sp' },
      fetch: fakeFetch(on('GET', `${API}/v1/me/player/recently-played`, () => json({ items: [], next: null }))),
    });
    expect(await spotifyCycle(empty, fakeSink(), new AbortController().signal)).toEqual({ items: 0 });
    const denied = fakeConn({
      secrets: { access_token: 'sp' },
      fetch: fakeFetch(
        on('GET', `${API}/v1/me/player/recently-played`, () =>
          json({ error: { status: 401, message: 'revoked' } }, 401),
        ),
      ),
    });
    expect(await spotifyCycle(denied, fakeSink(), new AbortController().signal)).toMatchObject({ auth_failure: true });
  });
});
