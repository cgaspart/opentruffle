import { api } from '../../../lib/api';
import { creationOptionsFromJSON, credentialToJSON, passkeyUnavailableReason } from '../../../lib/webauthn';

export type PasskeySetupErrorCode =
  | 'unsupported'
  | 'cancelled'
  | 'already_registered'
  | 'security'
  | 'rejected'
  | 'error';

export class PasskeySetupError extends Error {
  readonly code: PasskeySetupErrorCode;
  constructor(message: string, code: PasskeySetupErrorCode = 'error') {
    super(message);
    this.name = 'PasskeySetupError';
    this.code = code;
  }
}

/** Step 1 of passkey registration: request WebAuthn creation options from the box. */
export async function fetchPasskeyRegistrationOptions(label: string): Promise<Record<string, unknown>> {
  const unavailable = passkeyUnavailableReason();
  if (unavailable) throw new PasskeySetupError(unavailable, 'unsupported');
  const body = label.trim() ? { label: label.trim() } : {};
  return api.call('POST /auth/passkey/register/options', { body });
}

/**
 * Step 2 of passkey registration: invoke `navigator.credentials.create` immediately (no awaits
 * beforehand so Safari / iOS user activation stays intact) and verify the attestation on the box.
 */
export async function completePasskeyRegistration(
  options: Record<string, unknown>,
  label: string,
): Promise<string | null> {
  const unavailable = passkeyUnavailableReason();
  if (unavailable) throw new PasskeySetupError(unavailable, 'unsupported');
  const body = label.trim() ? { label: label.trim() } : {};
  let cred: Credential | null;
  try {
    cred = await navigator.credentials.create({ publicKey: creationOptionsFromJSON(options) });
  } catch (e) {
    const dom = e as DOMException | undefined;
    const name = dom?.name;
    if (name === 'NotAllowedError' || name === 'AbortError') {
      throw new PasskeySetupError('Passkey setup was cancelled.', 'cancelled');
    }
    if (name === 'InvalidStateError') {
      throw new PasskeySetupError('This device already has a passkey for this box.', 'already_registered');
    }
    if (name === 'SecurityError') {
      throw new PasskeySetupError(
        passkeyUnavailableReason() ??
          'Passkeys cannot be created on this address. Open the app over HTTPS or http://localhost.',
        'security',
      );
    }
    if (name === 'NotSupportedError') {
      throw new PasskeySetupError('This device or browser does not support creating a passkey here.', 'unsupported');
    }
    const detail = dom?.message?.trim();
    throw new PasskeySetupError(
      detail ? `This device could not create a passkey (${detail}).` : 'This device could not create a passkey.',
      'error',
    );
  }
  if (!cred) throw new PasskeySetupError('Passkey setup was cancelled.', 'cancelled');
  const res = await api.call('POST /auth/passkey/register/verify', {
    body: { response: credentialToJSON(cred as PublicKeyCredential), ...body },
  });
  if (!res.verified) throw new PasskeySetupError('The box did not accept that passkey.', 'rejected');
  return res.credential_id ?? null;
}

/**
 * Register a passkey for the signed-in account (Settings → Account, onboarding): ask the box
 * for creation options, let the platform authenticator create the credential, then verify it.
 * Returns the new credential id.
 */
export async function registerPasskey(label: string): Promise<string | null> {
  const options = await fetchPasskeyRegistrationOptions(label);
  return completePasskeyRegistration(options, label);
}
