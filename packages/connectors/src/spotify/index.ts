import type { BuiltinApp, ConnectionCtx, ContextSink, CycleResult, PlayerCardData, Tool } from '@opentruffle/shared';
import { z } from 'zod';
import { HttpError } from '../web/http.js';
import { defineTool, READ, ToolFailure, toMs, WRITE } from '../web/kit.js';
import {
  artistsOf,
  createSpotifyClient,
  describeItem,
  fmtDuration,
  type Paging,
  type PlayHistory,
  type SpotifyAlbum,
  type SpotifyApi,
  type SpotifyArtist,
  type SpotifyDevice,
  type SpotifyEpisode,
  type SpotifyPlayback,
  type SpotifyPlaylist,
  type SpotifyTrack,
  toSpotifyUri,
} from './api.js';

// ---------------------------------------------------------------------------
// Spotify (§4.9: "Spotify (Web API with PKCE; player card)"). Foreground tools for search,
// playback control, library and playlists; `spotify_now_playing` returns the structured player
// state the PWA renders as a player card. The background cycle summarises listening history.
// ---------------------------------------------------------------------------

export const SPOTIFY_BUNDLE_ID = 'dev.opentruffle.spotify';
export const SPOTIFY_SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'user-read-recently-played',
  'user-top-read',
  'user-library-read',
  'playlist-read-private',
  'playlist-modify-private',
  'playlist-modify-public',
];

/**
 * Player state for a `kind: 'player'` card: the shared `PlayerCardData` (§4.8, cards.ts), plus
 * Spotify-only details under `spotify` (stripped by `PlayerCardData.parse`). `spotify_now_playing`
 * is the `live.tool` for Spotify player cards. Nothing playing → `track: ''`, `is_playing: false`.
 */
export type SpotifyPlayerData = z.infer<typeof PlayerCardData> & {
  spotify: {
    item_type: 'track' | 'episode' | null;
    url: string | null;
    device_id: string | null;
    device_type: string | null;
    volume_percent: number | null;
  };
};

export function playerCard(p: SpotifyPlayback | undefined): SpotifyPlayerData {
  const it = p?.item ?? null;
  const out: SpotifyPlayerData = {
    provider: 'spotify',
    track: it?.name ?? '',
    is_playing: p?.is_playing ?? false,
    spotify: {
      item_type: it ? (it.type === 'episode' ? 'episode' : 'track') : null,
      url: it?.external_urls?.spotify ?? null,
      device_id: p?.device?.id ?? null,
      device_type: p?.device?.type ?? null,
      volume_percent: p?.device?.volume_percent ?? null,
    },
  };
  if (it) {
    const episode = it.type === 'episode';
    const artist = episode ? (it as SpotifyEpisode).show?.name : artistsOf(it as SpotifyTrack);
    const album = episode ? undefined : (it as SpotifyTrack).album?.name;
    const images = episode ? (it as SpotifyEpisode).images : (it as SpotifyTrack).album?.images;
    if (artist) out.artist = artist;
    if (album) out.album = album;
    if (images?.[0]?.url) out.art_url = images[0].url;
    if (Number.isInteger(it.duration_ms)) out.duration_ms = it.duration_ms;
    out.uri = it.uri;
  }
  if (p && typeof p.progress_ms === 'number') out.progress_ms = Math.round(p.progress_ms);
  if (p?.device?.name) out.device = p.device.name;
  return out;
}

/** Player commands fail with 404 when no device is active and 403 without Premium. */
async function player<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) {
      throw new ToolFailure(
        'No active Spotify device. Open Spotify on a phone, computer or speaker, or pick one with spotify_devices and pass its device_id.',
      );
    }
    if (err instanceof HttpError && err.status === 403) {
      throw new ToolFailure(`Spotify refused the player command (${err.message}); playback control needs Premium.`);
    }
    throw err;
  }
}

const SEARCH_TYPES = ['track', 'album', 'artist', 'playlist', 'show', 'episode'] as const;

function searchLine(type: (typeof SEARCH_TYPES)[number], x: Record<string, unknown>): string {
  const name = String(x.name ?? '');
  const uri = String(x.uri ?? '');
  switch (type) {
    case 'track': {
      const t = x as unknown as SpotifyTrack;
      return `${t.name} — ${artistsOf(t)} (${t.album?.name ?? ''}, ${fmtDuration(t.duration_ms)}) ${uri}`;
    }
    case 'album': {
      const a = x as unknown as SpotifyAlbum;
      return `${a.name} — ${artistsOf(a)}${a.release_date ? ` (${a.release_date.slice(0, 4)})` : ''} ${uri}`;
    }
    case 'artist': {
      const a = x as unknown as SpotifyArtist;
      return `${a.name}${a.genres?.length ? ` [${a.genres.slice(0, 3).join(', ')}]` : ''} ${uri}`;
    }
    case 'playlist': {
      const p = x as unknown as SpotifyPlaylist;
      const total = p.tracks?.total ?? p.items?.total;
      return `${p.name} by ${p.owner?.display_name ?? 'unknown'}${total !== undefined ? ` (${total} items)` : ''} ${uri}`;
    }
    default:
      return `${name} ${uri}`;
  }
}

export function spotifyTools(conn: ConnectionCtx, api: SpotifyApi = createSpotifyClient(conn)): Tool[] {
  const env = { service: 'Spotify', conn };
  const device = z.string().optional().describe('Target device id (default: the active device)');
  return [
    defineTool(
      {
        name: 'spotify_now_playing',
        description: 'What is playing on Spotify right now (track or episode, progress, device).',
        args: z.object({}),
        annotations: READ,
        async run(_a, ctx) {
          const p = await api<SpotifyPlayback>('/me/player', {
            query: { additional_types: 'track,episode' },
            signal: ctx.signal,
          });
          const card = playerCard(p);
          const item = p?.item;
          if (!item) return { content: 'Nothing is playing on Spotify.', data: card };
          const pos = card.progress_ms !== undefined ? ` at ${fmtDuration(card.progress_ms)}` : '';
          return {
            content: `${card.is_playing ? 'Playing' : 'Paused'}: ${describeItem(item)}${pos} of ${fmtDuration(
              item.duration_ms,
            )}${card.device ? ` on ${card.device}` : ''}. ${item.uri}`,
            data: card,
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_search',
        description: 'Search Spotify for tracks, albums, artists, playlists, shows or episodes. Returns spotify: URIs.',
        args: z.object({
          query: z.string().min(1),
          type: z.enum(SEARCH_TYPES).default('track'),
          limit: z.number().int().min(1).max(20).default(8),
        }),
        annotations: READ,
        async run(a, ctx) {
          const r = await api<Record<string, Paging<Record<string, unknown> | null>>>('/search', {
            query: { q: a.query, type: a.type, limit: a.limit },
            signal: ctx.signal,
          });
          const items = (r?.[`${a.type}s`]?.items ?? []).filter((x): x is Record<string, unknown> => x !== null);
          if (!items.length) return `No ${a.type}s found for "${a.query}".`;
          return {
            content: items.map((x, i) => `${i + 1}. ${searchLine(a.type, x)}`).join('\n'),
            data: items,
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_play',
        description:
          'Start or resume playback. uri: a track/episode (plays it) or an album/playlist/artist/show (plays that context); omit to resume.',
        args: z.object({
          uri: z.string().optional(),
          device_id: device,
          position_ms: z.number().int().nonnegative().optional(),
        }),
        annotations: WRITE,
        async run(a, ctx) {
          let body: Record<string, unknown> | undefined;
          if (a.uri) {
            const uri = toSpotifyUri(a.uri);
            const kind = uri.split(':')[1];
            body = kind === 'track' || kind === 'episode' ? { uris: [uri] } : { context_uri: uri };
          }
          if (a.position_ms !== undefined) body = { ...body, position_ms: a.position_ms };
          await player(() =>
            api('/me/player/play', {
              method: 'PUT',
              ...(a.device_id ? { query: { device_id: a.device_id } } : {}),
              ...(body ? { json: body } : {}),
              signal: ctx.signal,
            }),
          );
          return a.uri ? `Playing ${toSpotifyUri(a.uri)}.` : 'Resumed playback.';
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_pause',
        description: 'Pause Spotify playback.',
        args: z.object({ device_id: device }),
        annotations: WRITE,
        async run(a, ctx) {
          await player(() =>
            api('/me/player/pause', {
              method: 'PUT',
              ...(a.device_id ? { query: { device_id: a.device_id } } : {}),
              signal: ctx.signal,
            }),
          );
          return 'Paused.';
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_skip',
        description: 'Skip to the next or previous track.',
        args: z.object({ direction: z.enum(['next', 'previous']).default('next'), device_id: device }),
        annotations: WRITE,
        async run(a, ctx) {
          await player(() =>
            api(`/me/player/${a.direction}`, {
              method: 'POST',
              ...(a.device_id ? { query: { device_id: a.device_id } } : {}),
              signal: ctx.signal,
            }),
          );
          return a.direction === 'next' ? 'Skipped to the next track.' : 'Went back to the previous track.';
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_queue',
        description: 'Add a track or episode to the playback queue.',
        args: z.object({ uri: z.string().min(1), device_id: device }),
        annotations: WRITE,
        async run(a, ctx) {
          const uri = toSpotifyUri(a.uri);
          await player(() =>
            api('/me/player/queue', {
              method: 'POST',
              query: { uri, ...(a.device_id ? { device_id: a.device_id } : {}) },
              signal: ctx.signal,
            }),
          );
          return `Queued ${uri}.`;
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_volume',
        description: 'Set the playback volume (0-100).',
        args: z.object({ percent: z.number().int().min(0).max(100), device_id: device }),
        annotations: WRITE,
        async run(a, ctx) {
          await player(() =>
            api('/me/player/volume', {
              method: 'PUT',
              query: { volume_percent: a.percent, ...(a.device_id ? { device_id: a.device_id } : {}) },
              signal: ctx.signal,
            }),
          );
          return `Volume set to ${a.percent}%.`;
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_devices',
        description: 'List the Spotify Connect devices available for playback.',
        args: z.object({}),
        annotations: READ,
        async run(_a, ctx) {
          const r = await api<{ devices: SpotifyDevice[] }>('/me/player/devices', { signal: ctx.signal });
          const devices = r?.devices ?? [];
          if (!devices.length) return { content: 'No Spotify devices are online.', data: [] };
          return {
            content: devices
              .map(
                (d) =>
                  `${d.name} (${d.type})${d.is_active ? ' [active]' : ''}${
                    d.volume_percent !== null ? ` volume ${d.volume_percent}%` : ''
                  } id=${d.id ?? 'n/a'}`,
              )
              .join('\n'),
            data: devices,
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_transfer',
        description: 'Move playback to another device.',
        args: z.object({ device_id: z.string().min(1), play: z.boolean().default(true) }),
        annotations: WRITE,
        async run(a, ctx) {
          await player(() =>
            api('/me/player', {
              method: 'PUT',
              json: { device_ids: [a.device_id], play: a.play },
              signal: ctx.signal,
            }),
          );
          return `Playback moved to device ${a.device_id}.`;
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_recently_played',
        description: 'Tracks the user played recently, newest first.',
        args: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
        annotations: READ,
        async run(a, ctx) {
          const r = await api<Paging<PlayHistory>>('/me/player/recently-played', {
            query: { limit: a.limit },
            signal: ctx.signal,
          });
          const items = r?.items ?? [];
          if (!items.length) return 'No recently played tracks.';
          return {
            content: items
              .map((h) => `${h.played_at.slice(0, 16).replace('T', ' ')}  ${describeItem(h.track)}`)
              .join('\n'),
            data: items,
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_top',
        description: "The user's top artists or tracks over the last 4 weeks, 6 months or all time.",
        args: z.object({
          type: z.enum(['artists', 'tracks']).default('artists'),
          time_range: z.enum(['short_term', 'medium_term', 'long_term']).default('medium_term'),
          limit: z.number().int().min(1).max(50).default(10),
        }),
        annotations: READ,
        async run(a, ctx) {
          const r = await api<Paging<SpotifyArtist | SpotifyTrack>>(`/me/top/${a.type}`, {
            query: { time_range: a.time_range, limit: a.limit },
            signal: ctx.signal,
          });
          const items = r?.items ?? [];
          if (!items.length) return `No top ${a.type} yet.`;
          return {
            content: items
              .map((x, i) =>
                a.type === 'tracks'
                  ? `${i + 1}. ${describeItem(x as SpotifyTrack)}`
                  : `${i + 1}. ${searchLine('artist', x as unknown as Record<string, unknown>)}`,
              )
              .join('\n'),
            data: items,
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_playlists',
        description: "The user's playlists.",
        args: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
        annotations: READ,
        async run(a, ctx) {
          const r = await api<Paging<SpotifyPlaylist | null>>('/me/playlists', {
            query: { limit: a.limit },
            signal: ctx.signal,
          });
          const items = (r?.items ?? []).filter((p): p is SpotifyPlaylist => p !== null);
          if (!items.length) return 'No playlists.';
          return {
            content: items
              .map((p) => `${searchLine('playlist', p as unknown as Record<string, unknown>)} id=${p.id}`)
              .join('\n'),
            data: items,
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'spotify_playlist_add',
        description: 'Add tracks or episodes to one of the user’s playlists.',
        args: z.object({ playlist_id: z.string().min(1), uris: z.array(z.string().min(1)).min(1).max(100) }),
        annotations: WRITE,
        async run(a, ctx) {
          const id = toSpotifyUri(a.playlist_id, 'playlist').split(':').at(-1) ?? '';
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
            throw new ToolFailure(`"${a.playlist_id}" is not a valid Spotify playlist id`);
          }
          const uris = a.uris.map((u) => toSpotifyUri(u));
          const add = (path: string) =>
            api<{ snapshot_id: string }>(`/playlists/${encodeURIComponent(id)}/${path}`, {
              method: 'POST',
              json: { uris },
              signal: ctx.signal,
            });
          try {
            await add('items');
          } catch (err) {
            // Older API deployments only know the /tracks path.
            if (!(err instanceof HttpError) || (err.status !== 404 && err.status !== 405)) throw err;
            await add('tracks');
          }
          return `Added ${uris.length} item${uris.length === 1 ? '' : 's'} to playlist ${id}.`;
        },
      },
      env,
    ),
  ];
}

/** Hours of history the first cycle looks back over. */
export const SPOTIFY_FIRST_SYNC_LOOKBACK_MS = 24 * 3_600_000;

/** Summarise tracks played since the cursor (Unix ms of the newest play seen) as one context item. */
export async function spotifyCycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult> {
  const api = createSpotifyClient(conn);
  const cursor = conn.cursor.get();
  const after = cursor && /^\d+$/.test(cursor) ? Number(cursor) : Date.now() - SPOTIFY_FIRST_SYNC_LOOKBACK_MS;
  let r: Paging<PlayHistory> | undefined;
  try {
    r = await api<Paging<PlayHistory>>('/me/player/recently-played', { query: { limit: 50, after }, signal });
  } catch (err) {
    if (err instanceof HttpError && err.unauthorized) return { items: 0, auth_failure: true, error: err.message };
    if (err instanceof ToolFailure) return { items: 0, auth_failure: true, error: err.message };
    throw err;
  }
  const plays = (r?.items ?? [])
    .map((h) => ({ h, at: toMs(h.played_at) ?? 0 }))
    .filter((x) => x.at > after)
    .sort((a, b) => a.at - b.at);
  if (!plays.length) return { items: 0 };
  const first = plays[0]!;
  const last = plays.at(-1)!;
  const counts = new Map<string, number>();
  for (const { h } of plays) for (const a of h.track.artists) counts.set(a.name, (counts.get(a.name) ?? 0) + 1);
  const topArtists = [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([n, c]) => (c > 1 ? `${n} (${c})` : n));
  const lines = plays.map(({ h }) => `- ${h.played_at.slice(11, 16)} ${describeItem(h.track)}`);
  const content = [
    `Listened to ${plays.length} track${plays.length === 1 ? '' : 's'} on Spotify between ${first.h.played_at
      .slice(0, 16)
      .replace('T', ' ')} and ${last.h.played_at.slice(0, 16).replace('T', ' ')} UTC.`,
    `Top artists: ${topArtists.join(', ')}.`,
    ...lines,
  ].join('\n');
  await sink.submit({
    app_id: conn.appId,
    connection_id: conn.connectionId,
    external_id: `spotify:recent:${last.at}`,
    content,
    uris: [...new Set(plays.map(({ h }) => h.track.external_urls?.spotify).filter((u): u is string => !!u))].slice(
      0,
      10,
    ),
    priority: 'low',
    occurred_at: last.at,
  });
  return { items: 1, cursor: String(last.at) };
}

export const spotify: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: SPOTIFY_BUNDLE_ID,
    name: 'Spotify',
    version: '1.0.0',
    description: 'Search music and podcasts, control playback on your devices, and learn your listening taste.',
    phosphor_icon: 'SpotifyLogo',
    connections: 'multi',
    install_steps: [
      {
        type: 'text',
        id: 'client_id',
        scope: 'connection',
        label: 'Spotify app client ID',
        help: 'Spotify requires your own app: create one at developer.spotify.com/dashboard (Web API), add the redirect URI shown in Settings, then paste its Client ID here. No client secret is needed (PKCE).',
        validator: '^[0-9a-f]{32}$',
      },
      {
        type: 'oauth',
        scope: 'connection',
        provider: {
          authorize_url: 'https://accounts.spotify.com/authorize',
          token_url: 'https://accounts.spotify.com/api/token',
          scopes: SPOTIFY_SCOPES,
        },
        pkce: true,
      },
      {
        type: 'welcome',
        markdown: "Spotify is connected. Ask me to play something, or what you've been listening to.",
      },
    ],
    permissions_default: 'read_only',
    network: { egress: ['api.spotify.com', 'accounts.spotify.com'] },
    categories: ['music', 'media'],
    homepage: 'https://developer.spotify.com/documentation/web-api',
    requires_internet: true,
  },
  foreground: (conn) => spotifyTools(conn),
  background: { defaultSchedule: { kind: 'interval', every: '1h' }, cycle: spotifyCycle },
};
