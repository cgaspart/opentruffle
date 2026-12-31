/**
 * WebAuthn JSON helpers. The server speaks simplewebauthn's JSON shapes (base64url buffers);
 * browsers need ArrayBuffers. Native `parse*OptionsFromJSON` / `toJSON` are used when present.
 */

export function base64urlToBuffer(s: string): ArrayBuffer {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export function bufferToBase64url(buf: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

type Json = Record<string, unknown>;

interface CredentialDescriptorJSON {
  id: string;
  type: string;
  transports?: string[];
}

const descriptors = (list: unknown): PublicKeyCredentialDescriptor[] | undefined =>
  Array.isArray(list)
    ? (list as CredentialDescriptorJSON[]).map((d) => ({
        id: base64urlToBuffer(d.id),
        type: 'public-key' as const,
        ...(d.transports?.length ? { transports: d.transports as AuthenticatorTransport[] } : {}),
      }))
    : undefined;

/** simplewebauthn `PublicKeyCredentialRequestOptionsJSON` → native options. */
export function requestOptionsFromJSON(json: Json): PublicKeyCredentialRequestOptions {
  const o = (json.publicKey as Json | undefined) ?? json;
  const allow = descriptors(o.allowCredentials);
  return {
    challenge: base64urlToBuffer(String(o.challenge)),
    ...(typeof o.timeout === 'number' ? { timeout: o.timeout } : {}),
    ...(typeof o.rpId === 'string' ? { rpId: o.rpId } : {}),
    ...(allow ? { allowCredentials: allow } : {}),
    ...(typeof o.userVerification === 'string'
      ? { userVerification: o.userVerification as UserVerificationRequirement }
      : {}),
  };
}

/** simplewebauthn `PublicKeyCredentialCreationOptionsJSON` → native options. */
export function creationOptionsFromJSON(json: Json): PublicKeyCredentialCreationOptions {
  const o = (json.publicKey as Json | undefined) ?? json;
  const user = o.user as { id: string; name: string; displayName: string };
  const exclude = descriptors(o.excludeCredentials);
  return {
    rp: o.rp as PublicKeyCredentialRpEntity,
    user: { id: base64urlToBuffer(user.id), name: user.name, displayName: user.displayName },
    challenge: base64urlToBuffer(String(o.challenge)),
    pubKeyCredParams: o.pubKeyCredParams as PublicKeyCredentialParameters[],
    ...(typeof o.timeout === 'number' ? { timeout: o.timeout } : {}),
    ...(exclude ? { excludeCredentials: exclude } : {}),
    ...(o.authenticatorSelection
      ? { authenticatorSelection: o.authenticatorSelection as AuthenticatorSelectionCriteria }
      : {}),
    ...(typeof o.attestation === 'string' ? { attestation: o.attestation as AttestationConveyancePreference } : {}),
  };
}

/** Native credential → simplewebauthn `AuthenticationResponseJSON` / `RegistrationResponseJSON`. */
export function credentialToJSON(cred: PublicKeyCredential): Json {
  const withJson = cred as unknown as { toJSON?: () => Json };
  if (typeof withJson.toJSON === 'function') {
    try {
      const json = withJson.toJSON();
      if (json?.id && json.rawId === json.id && json.response) return json;
    } catch {
      // fall through to the manual encoding (some engines throw for attestation 'none')
    }
  }
  const r = cred.response;
  const response: Json = { clientDataJSON: bufferToBase64url(r.clientDataJSON) };
  if ('signature' in r) {
    const a = r as AuthenticatorAssertionResponse;
    response.authenticatorData = bufferToBase64url(a.authenticatorData);
    response.signature = bufferToBase64url(a.signature);
    if (a.userHandle) response.userHandle = bufferToBase64url(a.userHandle);
  } else {
    const a = r as AuthenticatorAttestationResponse;
    response.attestationObject = bufferToBase64url(a.attestationObject);
    if (typeof a.getTransports === 'function') {
      const transports = a.getTransports().filter(Boolean);
      if (transports.length > 0) response.transports = transports;
    }
  }
  const rawId = bufferToBase64url(cred.rawId);
  return {
    id: rawId,
    rawId,
    type: cred.type,
    response,
    clientExtensionResults: cred.getClientExtensionResults(),
    ...(cred.authenticatorAttachment ? { authenticatorAttachment: cred.authenticatorAttachment } : {}),
  };
}

/** Browser URL hostnames have already been parsed and normalized. */
export function isIpHostname(host: string): boolean {
  return host.includes(':') || /^(?:\d+\.){3}\d+$/.test(host);
}

export function localhostPasskeyUrl(loc: Pick<Location, 'href'> = window.location): string | null {
  const url = new URL(loc.href);
  if (!isIpHostname(url.hostname) || !(url.hostname.startsWith('127.') || url.hostname === '[::1]')) return null;
  url.hostname = 'localhost';
  return url.href;
}

export function passkeyUnavailableReason(): string | null {
  if (typeof window === 'undefined') return 'This browser does not support passkeys.';
  if (isIpHostname(window.location.hostname))
    return 'Passkeys cannot be used on an IP address. Use localhost or your HTTPS hostname.';
  if (!window.isSecureContext) return 'Passkeys require HTTPS or localhost.';
  return window.PublicKeyCredential && navigator.credentials ? null : 'This browser does not support passkeys.';
}
