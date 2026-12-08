import { useBoxTimeZone } from '../../lib/auth';

/**
 * The zone Home shows times and days in: the user's configured `settings.timezone` (the zone
 * the server writes its own text in, such as the briefing's date), or the browser's zone
 * (undefined) until settings load or when the setting is not a zone `Intl` knows. The same zone
 * Dream and Settings use (`useBoxTimeZone`).
 *
 * The card shell reads it and hands it to the renderers (`CardRendererProps.timeZone`), so the
 * renderers stay plain components that need no query client.
 */
export function useUserTimeZone(): string | undefined {
  return useBoxTimeZone();
}
