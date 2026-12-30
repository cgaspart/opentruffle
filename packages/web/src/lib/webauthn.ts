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
    ? (list as CredentialDescriptorJSON[]).map((d) => {
        const transports = Array.isArray(d.transports)
          ? (d.transports.filter((t) => typeof t === 'string' && t.length > 0) as AuthenticatorTransport[])
          : [];
        return {
          id: base64urlToBuffer(d.id),
          type: 'public-key' as const,
          ...(transports.length > 0 ? { transports } : {}),
        };
      })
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
      const resp = json?.response as Json | undefined;
      if (
        json &&
        typeof json.id === 'string' &&
        json.id.length > 0 &&
        json.rawId === json.id &&
        json.type === 'public-key' &&
        resp &&
        typeof resp.clientDataJSON === 'string' &&
        (typeof resp.attestationObject === 'string' ||
          (typeof resp.authenticatorData === 'string' && typeof resp.signature === 'string'))
      ) {
        return json;
      }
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

const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/** True when a hostname is an IPv4 or IPv6 address (WebAuthn forbids IP addresses as RP IDs). */
export function isIpHostname(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (!bare) return false;
  if (bare.includes(':')) return true;
  if (!IPV4_RE.test(bare)) return false;
  return bare.split('.').every((part) => Number(part) <= 255);
}

/** When opened on a loopback IP (e.g. `http://127.0.0.1:7300`), return the equivalent `localhost` URL. */
export function localhostPasskeyUrl(
  loc: Pick<Location, 'protocol' | 'hostname' | 'port' | 'pathname' | 'search' | 'hash'> | undefined = typeof window !==
  'undefined'
    ? window.location
    : undefined,
): string | null {
  if (!loc) return null;
  const bare = loc.hostname.replace(/^\[|\]$/g, '');
  if (bare !== '::1' && !bare.startsWith('127.')) return null;
  const port = loc.port ? `:${loc.port}` : '';
  return `${loc.protocol}//localhost${port}${loc.pathname}${loc.search}${loc.hash}`;
}

export const passkeysSupported = (): boolean =>
  typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function' && !!navigator.credentials;

/**
 * Why passkeys cannot be used in this browser/origin right now, or null when WebAuthn can run.
 * Browsers expose `window.PublicKeyCredential` on `http://127.0.0.1` even though WebAuthn rejects
 * IP addresses as relying-party IDs with `SecurityError`, so check the hostname explicitly.
 */
export function passkeyUnavailableReason(
  loc: Pick<Location, 'protocol' | 'hostname' | 'port' | 'pathname' | 'search' | 'hash'> | undefined = typeof window !==
  'undefined'
    ? window.location
    : undefined,
): string | null {
  if (!passkeysSupported()) return 'This browser does not support passkeys.';
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return 'Passkeys require HTTPS or localhost.';
  }
  if (loc && isIpHostname(loc.hostname)) {
    const local = localhostPasskeyUrl(loc);
    if (local) {
      const origin = `${loc.protocol}//localhost${loc.port ? `:${loc.port}` : ''}`;
      return `Passkeys cannot be used on an IP address. Open ${origin} (or your HTTPS address) instead.`;
    }
    return 'Passkeys require a domain name (such as localhost or your HTTPS address), not an IP address.';
  }
  return null;
}
