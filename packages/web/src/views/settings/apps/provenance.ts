import { type App, type CatalogEntry, hasUnofficialCategory, type SkillInfo } from '@opentruffle/shared';

/**
 * "Unofficial" integrations (Truffle's privacy policy: integrations may be marked unofficial).
 * An integration is unofficial when it is not made or endorsed by the service it connects to:
 * a third-party app, or a site skill that drives the service's website through the local browser
 * because there is no public API. The box says so in `CatalogEntry.unofficial` and
 * `App.unofficial` (shared apps.ts); site skills are unofficial by nature.
 */

export { UNOFFICIAL_CATEGORY } from '@opentruffle/shared';

export const UNOFFICIAL_HINT =
  'Not made or endorsed by the service it connects to. It may stop working when the service changes, and using it may be against that service’s terms.';

export const SITE_SKILL_HINT =
  'Drives the site’s own web pages in the local browser because the site has no public API. Not made or endorsed by the site.';

/**
 * Whether a catalog entry or installed app is unofficial: the box's `unofficial` flag, or (from a
 * core that predates it) the `unofficial` category.
 */
export function isUnofficial(
  x: Pick<CatalogEntry, 'unofficial' | 'categories'> | Pick<App, 'unofficial' | 'manifest'> | null | undefined,
): boolean {
  if (!x) return false;
  if (x.unofficial !== undefined) return x.unofficial;
  return hasUnofficialCategory('manifest' in x ? x.manifest.categories : x.categories);
}

/** Bundled skills are the browser site skills (`skills/sites`): unofficial by nature. */
export function isSiteSkill(skill: Pick<SkillInfo, 'source'>): boolean {
  return skill.source === 'bundled';
}
