import type { ConnectionCtx } from '@opentruffle/shared';
import { type Query, requestJson } from '../web/http.js';
import { requireSecret } from '../web/kit.js';

// ---------------------------------------------------------------------------
// Spotify Web API client (PKCE OAuth tokens come from the apps runtime via ctx.secret).
// ---------------------------------------------------------------------------

export const SPOTIFY_API = 'https://api.spotify.com/v1';

export interface SpotifyImage {
  url: string;
  width?: number | null;
  height?: number | null;
}
export interface SpotifyArtist {
  id: string;
  name: string;
  uri: string;
  genres?: string[];
  external_urls?: { spotify?: string };
}
export interface SpotifyAlbum {
  id: string;
  name: string;
  uri: string;
  images?: SpotifyImage[];
  artists?: SpotifyArtist[];
  release_date?: string;
  external_urls?: { spotify?: string };
}
export interface SpotifyTrack {
  id: string;
  name: string;
  uri: string;
  duration_ms: number;
  artists: SpotifyArtist[];
  album?: SpotifyAlbum;
  external_urls?: { spotify?: string };
  type?: 'track';
}
export interface SpotifyEpisode {
  id: string;
  name: string;
  uri: string;
  duration_ms: number;
  show?: { name: string };
  images?: SpotifyImage[];
  external_urls?: { spotify?: string };
  type: 'episode';
}
export interface SpotifyDevice {
  id: string | null;
  name: string;
  type: string;
  is_active: boolean;
  volume_percent: number | null;
}
export interface SpotifyPlayback {
  is_playing: boolean;
  progress_ms: number | null;
  shuffle_state?: boolean;
  repeat_state?: string;
  currently_playing_type?: string;
  device?: SpotifyDevice;
  context?: { uri: string; type: string } | null;
  item: SpotifyTrack | SpotifyEpisode | null;
}
export interface SpotifyPlaylist {
  id: string;
  name: string;
  uri: string;
  owner?: { display_name?: string };
  tracks?: { total: number };
  items?: { total: number };
  external_urls?: { spotify?: string };
}
export interface Paging<T> {
  items: T[];
  next: string | null;
  total?: number;
  cursors?: { after?: string; before?: string } | null;
}
export interface PlayHistory {
  track: SpotifyTrack;
  played_at: string;
  context?: { uri: string; type: string } | null;
}

export interface SpotifyCall {
  method?: string;
  query?: Query;
  json?: unknown;
  signal?: AbortSignal;
}

export function createSpotifyClient(conn: ConnectionCtx) {
  return async function api<T>(path: string, o: SpotifyCall = {}): Promise<T | undefined> {
    const token = await requireSecret(conn, 'access_token', 'Spotify');
    return requestJson<T>(conn.fetch, `${SPOTIFY_API}${path}`, {
      ...(o.method ? { method: o.method } : {}),
      ...(o.query ? { query: o.query } : {}),
      ...(o.json !== undefined ? { json: o.json } : {}),
      // PUT/POST player commands without a JSON body still need a Content-Length.
      ...(o.method && o.method !== 'GET' && o.json === undefined ? { body: '' } : {}),
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      what: 'Spotify',
      ...(o.signal ? { signal: o.signal } : {}),
    });
  };
}

export type SpotifyApi = ReturnType<typeof createSpotifyClient>;

export const artistsOf = (t: { artists?: SpotifyArtist[] }) => (t.artists ?? []).map((a) => a.name).join(', ');

export function describeItem(item: SpotifyTrack | SpotifyEpisode): string {
  if (item.type === 'episode') return `${item.name} — ${item.show?.name ?? 'podcast'}`;
  const t = item as SpotifyTrack;
  return `${t.name} — ${artistsOf(t)}${t.album ? ` (${t.album.name})` : ''}`;
}

export const fmtDuration = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** Accept spotify: URIs, open.spotify.com links or bare ids (with a default type). */
export function toSpotifyUri(raw: string, defaultType = 'track'): string {
  const v = raw.trim();
  if (/^spotify:[a-z]+:[A-Za-z0-9]+$/.test(v)) return v;
  const m = /open\.spotify\.com\/(?:intl-[a-z]+\/)?(track|album|artist|playlist|episode|show)\/([A-Za-z0-9]+)/.exec(v);
  if (m) return `spotify:${m[1]}:${m[2]}`;
  if (/^[A-Za-z0-9]{22}$/.test(v)) return `spotify:${defaultType}:${v}`;
  return v;
}
