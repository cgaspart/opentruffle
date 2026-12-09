import { AppManifest, type ToolCtx } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  DEVWORLD_APP_IDS,
  devworldApps,
  OLD_WEATHER_BUNDLE_ID,
  RESY_BUNDLE_ID,
  SCRIPT,
  type TableBooking,
} from '../src/index.ts';

const ctx: ToolCtx = {
  runId: 'r1',
  threadId: 0,
  trigger: 'user',
  signal: new AbortController().signal,
  progress: () => {},
};

describe('devworldApps', () => {
  it('are valid built-in apps, one per id the seeder installs', () => {
    const apps = devworldApps();
    expect(apps.map((a) => a.manifest.bundle_id)).toEqual([...DEVWORLD_APP_IDS]);
    for (const a of apps) {
      expect(() => AppManifest.parse(a.manifest)).not.toThrow();
      expect(a.manifest.install_steps ?? []).toEqual([]);
    }
  });

  it('include the app the approval demo uninstalls', () => {
    expect(OLD_WEATHER_BUNDLE_ID).toBe(SCRIPT.approvalAppId);
    expect(devworldApps().find((a) => a.manifest.bundle_id === SCRIPT.approvalAppId)?.manifest.name).toBe(
      'Old Weather',
    );
  });

  it('book the table the restaurant demo asks for (resy.default.book_table)', async () => {
    const booked: TableBooking[] = [];
    const app = devworldApps({ onBooking: (b) => booked.push(b) }).find((a) => a.manifest.bundle_id === RESY_BUNDLE_ID);
    // The app part of a qualified tool name is the bundle id's last segment.
    expect(RESY_BUNDLE_ID.split('.').at(-1)).toBe('resy');
    const book = app?.foreground?.({} as never).find((t) => t.name === 'book_table');
    const ok = await book!.execute({ venue: 'The Pergola', party_size: 2, date: 'friday', time: '19:00' }, ctx);
    expect(ok.isError).toBeUndefined();
    // mock-llm's pergola-book-confirm only confirms a result that says it is booked.
    expect(ok.content).toMatch(/^Booked: a table for 2 at The Pergola, friday at 19:00 \(confirmation RT-\d+\)\.$/);
    expect(booked).toHaveLength(1);
    const bad = await book!.execute({ venue: 'The Pergola', party_size: 0, date: 'friday', time: '19:00' }, ctx);
    expect(bad.isError).toBe(true);
  });
});
