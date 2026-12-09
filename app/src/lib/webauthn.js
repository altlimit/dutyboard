// Passkeys, between the auth API and the browser.
//
// The API speaks JSON, so its WebAuthn options carry every binary field as base64url; the
// browser's navigator.credentials wants ArrayBuffers going in and hands ArrayBuffers back. These
// are the two conversions and nothing else: the ceremony itself is in altengine.js.

export const passkeysSupported = () => typeof window !== "undefined" && typeof window.PublicKeyCredential !== "undefined";

function toBuf(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4;
  if (pad) s += "====".slice(pad);
  const bin = atob(s);
  const b = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
  return b.buffer;
}

function toB64u(buf) {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const ids = (list) => list && list.map((c) => ({ ...c, id: toBuf(c.id) }));

/** Registration options from /passkey/register/start, ready for navigator.credentials.create. */
export const createOptions = (o) => ({ ...o, challenge: toBuf(o.challenge), user: { ...o.user, id: toBuf(o.user.id) }, excludeCredentials: ids(o.excludeCredentials) });

/** Sign-in options from /passkey/login/start, ready for navigator.credentials.get. */
export const requestOptions = (o) => ({ ...o, challenge: toBuf(o.challenge), allowCredentials: ids(o.allowCredentials) || undefined });

const extensions = (cred) => (cred.getClientExtensionResults ? cred.getClientExtensionResults() : {});

/** A new credential, as /passkey/register/finish reads it. */
export function registrationJSON(cred) {
  const r = cred.response;
  return {
    id: cred.id,
    rawId: toB64u(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: toB64u(r.clientDataJSON),
      attestationObject: toB64u(r.attestationObject),
      transports: r.getTransports ? r.getTransports() : [],
    },
    clientExtensionResults: extensions(cred),
    authenticatorAttachment: cred.authenticatorAttachment || undefined,
  };
}

/** A signed assertion, as /passkey/login/finish reads it. */
export function assertionJSON(cred) {
  const r = cred.response;
  return {
    id: cred.id,
    rawId: toB64u(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: toB64u(r.clientDataJSON),
      authenticatorData: toB64u(r.authenticatorData),
      signature: toB64u(r.signature),
      userHandle: r.userHandle ? toB64u(r.userHandle) : undefined,
    },
    clientExtensionResults: extensions(cred),
    authenticatorAttachment: cred.authenticatorAttachment || undefined,
  };
}

/**
 * What a person should read when the browser's passkey prompt ends without a passkey. Closing the
 * prompt is a choice, not a failure, so it says nothing alarming; the rest are the browser's own
 * words, which are rarely useful to anyone.
 */
export function passkeyFailure(err, doing) {
  const name = err && err.name;
  if (name === "NotAllowedError" || name === "AbortError") return `No passkey was ${doing} — the prompt was closed or timed out.`;
  if (name === "InvalidStateError") return "This device already has a passkey for this account.";
  if (name === "SecurityError") return "This browser will not use passkeys on this page's address.";
  return (err && err.message) || String(err);
}
