// Browser side of the passkey ceremonies. The server speaks WebAuthn's JSON
// form (base64url strings); navigator.credentials needs ArrayBuffers.

/** Why this page cannot use passkeys, or null when it can. */
export function passkeyUnavailableReason(): string | null {
  const host = window.location.hostname;
  // IPv6 hosts are bracketed. WebAuthn relying party IDs cannot be IP addresses.
  if (window.isSecureContext === false || host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) {
    return 'Passkeys need HTTPS (or localhost) and a host name rather than an IP address.';
  }
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) {
    return 'This browser does not support passkeys.';
  }
  return null;
}

export function parseCreationOptions(json: PublicKeyCredentialCreationOptionsJSON): PublicKeyCredentialCreationOptions {
  if (typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function') {
    return PublicKeyCredential.parseCreationOptionsFromJSON(json);
  }
  return {
    ...json,
    challenge: fromBase64Url(json.challenge),
    user: { ...json.user, id: fromBase64Url(json.user.id) },
    excludeCredentials: json.excludeCredentials?.map(decodeDescriptor),
  } as PublicKeyCredentialCreationOptions;
}

export function parseRequestOptions(json: PublicKeyCredentialRequestOptionsJSON): PublicKeyCredentialRequestOptions {
  if (typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function') {
    return PublicKeyCredential.parseRequestOptionsFromJSON(json);
  }
  return {
    ...json,
    challenge: fromBase64Url(json.challenge),
    allowCredentials: json.allowCredentials?.map(decodeDescriptor),
  } as PublicKeyCredentialRequestOptions;
}

export function credentialToJSON(credential: PublicKeyCredential): unknown {
  if (typeof credential.toJSON === 'function') return credential.toJSON();
  const response = credential.response as AuthenticatorAttestationResponse & AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: response.attestationObject
      ? {
          clientDataJSON: toBase64Url(response.clientDataJSON),
          attestationObject: toBase64Url(response.attestationObject),
          transports: response.getTransports?.() ?? [],
        }
      : {
          clientDataJSON: toBase64Url(response.clientDataJSON),
          authenticatorData: toBase64Url(response.authenticatorData),
          signature: toBase64Url(response.signature),
          userHandle: response.userHandle ? toBase64Url(response.userHandle) : undefined,
        },
  };
}

// Matched by name: not every DOMException implementation extends Error.
function errorName(error: unknown): string {
  return (error as { name?: string } | null)?.name ?? '';
}

/** The person dismissed the browser's passkey prompt, or let it time out. */
export function isPasskeyCancelled(error: unknown): boolean {
  return ['NotAllowedError', 'AbortError'].includes(errorName(error));
}

/** Explains the browser errors whose own messages do not say what to fix. */
export function passkeyErrorMessage(error: unknown): string | null {
  if (errorName(error) === 'SecurityError') {
    return 'The panel’s passkey settings do not match this address. Check MCM_WEB_AUTHN_RPID and MCM_WEB_AUTHN_RP_ORIGIN.';
  }
  if (errorName(error) === 'InvalidStateError') return 'This device already has a passkey for your account.';
  return null;
}

function decodeDescriptor(descriptor: PublicKeyCredentialDescriptorJSON) {
  return { ...descriptor, id: fromBase64Url(descriptor.id) };
}

function fromBase64Url(value: string): ArrayBuffer {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0)).buffer;
}

function toBase64Url(buffer: ArrayBuffer): string {
  const binary = String.fromCharCode(...new Uint8Array(buffer));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
