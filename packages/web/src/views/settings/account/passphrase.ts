import type { PassphraseChange } from '@opentruffle/shared';
import { type ApiClient, createApiClient, isApiError, notifyUnauthorized } from '../../../lib/api';

/**
 * `POST /auth/passphrase` outside the app-wide client, whose every 401 from a session route
 * signs the device out. A wrong *current* passphrase is a mistake in the form, not an expired
 * session: the person must stay signed in and see it next to the field.
 *
 * The box should answer a wrong current passphrase with 403 `bad_credentials` (api.ts does not
 * say which status; reported as a contract gap). A 401 whose code is `bad_credentials` is read
 * the same way, so either server behaviour is safe; any other 401 still signs the device out.
 */
const client = createApiClient();

export function isWrongPassphrase(e: unknown): boolean {
  return isApiError(e) && (e.code === 'bad_credentials' || e.status === 403);
}

export async function changePassphrase(
  body: PassphraseChange,
  api: Pick<ApiClient, 'call'> = client,
  onSignedOut: (key: string) => void = notifyUnauthorized,
): Promise<void> {
  try {
    await api.call('POST /auth/passphrase', { body });
  } catch (e) {
    if (isApiError(e, 401) && !isWrongPassphrase(e)) onSignedOut('POST /auth/passphrase');
    throw e;
  }
}
