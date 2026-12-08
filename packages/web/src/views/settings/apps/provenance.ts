/**
 * "Unofficial" integrations (Truffle's privacy policy: integrations may be marked unofficial).
 * An integration is unofficial when it is not made or endorsed by the service it connects to:
 * a third-party app, or a site skill that drives the service's website through the local browser
 * because there is no public API. The shared contract has no field for it yet, so the marker is
 * the `unofficial` category on a manifest or catalog entry; site skills are unofficial by nature.
 */

export const UNOFFICIAL_CATEGORY = 'unofficial';

export const UNOFFICIAL_HINT =
  'Not made or endorsed by the service it connects to. It may stop working when the service changes, and using it may be against that service’s terms.';

export const SITE_SKILL_HINT =
  'Drives the site’s own web pages in the local browser because the site has no public API. Not made or endorsed by the site.';

export function isUnofficial(categories: readonly string[] | null | undefined): boolean {
  return (categories ?? []).some((c) => c.trim().toLowerCase() === UNOFFICIAL_CATEGORY);
}

/** Bundled skills are the browser site skills (`skills/sites`): unofficial by nature. */
export function isSiteSkill(skill: { source: string }): boolean {
  return skill.source === 'bundled';
}
