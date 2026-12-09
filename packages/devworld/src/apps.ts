import type { BuiltinApp, Tool, ToolResult } from '@opentruffle/shared';
import { PLACES, SCRIPT } from './persona.js';

/**
 * The apps installed on the persona's box. They are in-process `BuiltinApp`s (no container, no
 * network), installed by the seeder through the real installer so the demo's app flows act on
 * apps that exist:
 *
 * - "Old Weather", the weather app she stopped using: what the Convo approval demo asks to
 *   uninstall (`SCRIPT.approvalAsk`; `app_uninstall` always needs approval, §4.3).
 * - A table reservation app (`resy`): what the restaurant demo books The Pergola through
 *   (mock-llm's built-in pergola-booking scenario calls `resy.default.book_table`).
 *
 * The composition root that owns the box registers them with the apps module (core's
 * `builtinApps` option); `DevworldTarget.apps` installs them.
 */

export const OLD_WEATHER_BUNDLE_ID = SCRIPT.approvalAppId;
export const RESY_BUNDLE_ID = 'dev.devworld.resy';
/** What the seeder installs (`DevworldTarget.apps`). */
export const DEVWORLD_APP_IDS: readonly string[] = [OLD_WEATHER_BUNDLE_ID, RESY_BUNDLE_ID];

export interface TableBooking {
  confirmation: string;
  venue: string;
  party_size: number;
  date: string;
  time: string;
}

export interface DevworldAppsOptions {
  /** Called for every table booked (tests). */
  onBooking?(booking: TableBooking): void;
}

const READ_ONLY = { readOnlyHint: true } as const;

function oldWeather(): BuiltinApp {
  const forecast: Tool = {
    name: 'forecast',
    description: 'Today’s forecast for a city (the old app’s data stopped updating last spring).',
    inputSchema: {
      type: 'object',
      properties: { city: { type: 'string', description: 'City name, e.g. "Brooklyn".' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    async execute(args): Promise<ToolResult> {
      const city = (args as { city?: string }).city?.trim() || 'Brooklyn';
      return { content: `${city}: no current forecast. Old Weather's data stopped updating in March.` };
    },
  };
  return {
    manifest: {
      manifest_version: 1,
      bundle_id: OLD_WEATHER_BUNDLE_ID,
      name: 'Old Weather',
      version: '2.3.1',
      description: 'A weather app Maya used before switching. It no longer updates.',
      phosphor_icon: 'CloudSun',
      connections: 'single',
      install_steps: [],
      permissions_default: 'read_only',
      categories: ['weather'],
      requires_internet: false,
    },
    foreground: () => [forecast],
  };
}

function reservations(o: DevworldAppsOptions): BuiltinApp {
  let bookings = 0;
  const book: Tool = {
    name: 'book_table',
    description: 'Book a restaurant table. Returns the confirmation.',
    inputSchema: {
      type: 'object',
      properties: {
        venue: { type: 'string', description: `The restaurant, e.g. "${PLACES.pergola.name}".` },
        party_size: { type: 'integer', minimum: 1, maximum: 12 },
        date: { type: 'string', description: 'The day, e.g. "friday" or "2026-12-11".' },
        time: { type: 'string', description: '24-hour time, e.g. "19:00".' },
      },
      required: ['venue', 'party_size', 'date', 'time'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    async execute(args): Promise<ToolResult> {
      const a = args as { venue?: unknown; party_size?: unknown; date?: unknown; time?: unknown };
      if (typeof a.venue !== 'string' || !a.venue.trim()) return { content: 'venue is required', isError: true };
      const size = Number(a.party_size);
      if (!Number.isInteger(size) || size < 1 || size > 12) {
        return { content: 'party_size must be a whole number from 1 to 12', isError: true };
      }
      bookings++;
      const booking: TableBooking = {
        confirmation: `RT-${String(4820 + bookings)}`,
        venue: a.venue.trim(),
        party_size: size,
        date: String(a.date ?? 'today'),
        time: String(a.time ?? '19:00'),
      };
      o.onBooking?.(booking);
      return {
        content: `Booked: a table for ${booking.party_size} at ${booking.venue}, ${booking.date} at ${booking.time} (confirmation ${booking.confirmation}).`,
        data: booking,
      };
    },
  };
  return {
    manifest: {
      manifest_version: 1,
      bundle_id: RESY_BUNDLE_ID,
      name: 'Table reservations',
      version: '1.4.0',
      description: 'Book restaurant tables.',
      phosphor_icon: 'ForkKnife',
      connections: 'single',
      install_steps: [],
      permissions_default: 'read_write',
      categories: ['food'],
      requires_internet: false,
    },
    foreground: () => [book],
  };
}

/** The persona's apps, to register with the box (`builtinApps`) and install while seeding. */
export function devworldApps(o: DevworldAppsOptions = {}): BuiltinApp[] {
  return [oldWeather(), reservations(o)];
}
