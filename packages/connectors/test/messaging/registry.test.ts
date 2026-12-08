import { AppManifest } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { builtinApps, DISCORD_APP_ID, SLACK_APP_ID, TELEGRAM_APP_ID } from '../../src/index.js';

describe('connector registry (messaging)', () => {
  it('registers the Slack, Telegram and Discord apps with unique bundle ids', () => {
    const ids = builtinApps.map((a) => AppManifest.parse(a.manifest).bundle_id);
    expect(ids).toEqual(expect.arrayContaining([SLACK_APP_ID, TELEGRAM_APP_ID, DISCORD_APP_ID]));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
