import { describe, expect, it } from 'vitest';
import { lastView, rememberView } from '../../src/lib/last-view';

describe('lastView', () => {
  it('is Home until another view opens, and ignores Settings pages', () => {
    rememberView('/settings/apps?tab=store');
    rememberView('/settings');
    expect(lastView()).toBe('/');
    rememberView('/convo/10');
    rememberView('/settings/voice');
    expect(lastView()).toBe('/convo/10');
  });
});
