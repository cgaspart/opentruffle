import { api } from '../../../lib/api';
import { creationOptionsFromJSON, credentialToJSON, passkeysSupported } from '../../../lib/webauthn';

export class PasskeySetupError extends Error {}

/**
 * Register a passkey for the signed-in account (Settings → Account, onboarding): ask the box
 * for creation options, let the platform authenticator create the credential, then verify it.
 * Returns the new credential id.
 */
export async function registerPasskey(label: string): Promise<string | null> {
  if (!passkeysSupported()) throw new PasskeySetupError('This browser does not support passkeys.');
  const body = label.trim() ? { label: label.trim() } : {};
  const options = await api.call('POST /auth/passkey/register/options', { body });
  let cred: Credential | null;
  try {
    cred = await navigator.credentials.create({ publicKey: creationOptionsFromJSON(options) });
  } catch (e) {
    const name = (e as DOMException)?.name;
    if (name === 'NotAllowedError' || name === 'AbortError')
      throw new PasskeySetupError('Passkey setup was cancelled.');
    if (name === 'InvalidStateError') throw new PasskeySetupError('This device already has a passkey for this box.');
    throw new PasskeySetupError('This device could not create a passkey.');
  }
  if (!cred) throw new PasskeySetupError('Passkey setup was cancelled.');
  const res = await api.call('POST /auth/passkey/register/verify', {
    body: { response: credentialToJSON(cred as PublicKeyCredential), ...body },
  });
  if (!res.verified) throw new PasskeySetupError('The box did not accept that passkey.');
  return res.credential_id ?? null;
}
