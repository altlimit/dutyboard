// The browser's half of DutyBoard.
//
// Three things, and the split between them is the whole architecture:
//
//   auth       sign up / sign in against /v1/auth/<instance>. The id_token that comes
//              back is kept in localStorage and sent as a bearer on everything below.
//   datastore  READS ONLY, straight from the browser. Row rules on the auth instance
//              AND `owner_uid = you` into every query server-side, so the page just asks
//              for what it wants and cannot see anyone else's board.
//   api        every WRITE, through the function. A duty transition touches more than
//              one collection at once, which a row rule cannot scope — so the state
//              machine lives on the server and the page posts intentions to it.
//
// There is no API key here, and no backend of our own.

import { config } from "../config.js";
import { socketTarget } from "./livesocket.js";
import { assertionJSON, createOptions, registrationJSON, requestOptions } from "./webauthn.js";

const seg = (s) => encodeURIComponent(String(s));

const LS = { id: "dutyboard.id_token", refresh: "dutyboard.refresh_token", user: "dutyboard.user", exp: "dutyboard.expires_at" };

function loadSession() {
  try {
    const user = localStorage.getItem(LS.user);
    return {
      idToken: localStorage.getItem(LS.id) || null,
      refreshToken: localStorage.getItem(LS.refresh) || null,
      expiresAt: Number(localStorage.getItem(LS.exp)) || 0,
      user: user ? JSON.parse(user) : null,
    };
  } catch {
    return { idToken: null, refreshToken: null, expiresAt: 0, user: null };
  }
}

function saveSession(s) {
  try {
    for (const [k, v] of [
      [LS.id, s.idToken],
      [LS.refresh, s.refreshToken],
      [LS.user, s.user ? JSON.stringify(s.user) : null],
      [LS.exp, s.expiresAt ? String(s.expiresAt) : null],
    ]) {
      if (v) localStorage.setItem(k, v);
      else localStorage.removeItem(k);
    }
  } catch {
    /* private mode — the session just will not survive a reload */
  }
}

let session = loadSession();

// Another tab signed in, signed out, or refreshed. A refresh token is SINGLE USE: the tab that
// spends it gets a new one and this tab's copy is dead the moment it does. Without this, two open
// tabs sign each other out an hour in — one refreshes, the other tries its stale token, is refused,
// and clears the session. localStorage tells every other tab what the new tokens are.
if (typeof window !== "undefined" && window.addEventListener) {
  window.addEventListener("storage", (e) => {
    if (!e || (e.key !== LS.id && e.key !== LS.refresh && e.key !== null)) return;
    const stored = loadSession();
    if (stored.idToken === session.idToken && stored.refreshToken === session.refreshToken) return;
    session = stored;
    accessChecked = null;
    notify();
  });
}

// Anyone who needs to re-render when the session changes. This file stays free of any
// framework — `src/lib/session.js` is the thin Vue layer over this — but a module-level
// `session` that views read through a plain function is invisible to reactivity, and the
// symptom is a navigation bar that never notices you signed in.
const watchers = new Set();
const notify = () => watchers.forEach((fn) => fn(session));

/** Observe sign-in / sign-out / refresh. Returns an unsubscribe. */
export function onSessionChange(fn) {
  watchers.add(fn);
  return () => watchers.delete(fn);
}

/** An error carrying the API's structured `{code, message}` and the HTTP status. */
export class ApiError extends Error {
  constructor({ code, message, status, details }) {
    super(message || code || `HTTP ${status}`);
    this.name = "ApiError";
    this.code = code || "INTERNAL";
    this.status = status;
    this.details = details;
  }
}

export const currentUser = () => session.user;
export const isSignedIn = () => !!session.idToken;

async function parseError(res) {
  let code, message, details;
  try {
    const body = await res.json();
    if (body && body.error) ({ code, message, details } = body.error);
  } catch {
    /* non-JSON body */
  }
  return new ApiError({ code, message, status: res.status, details });
}

async function raw(method, url, { body, bearer, headers, signal } = {}) {
  const h = { ...(headers || {}) };
  if (bearer) h.authorization = "Bearer " + bearer;
  let payload;
  if (body !== undefined) {
    h["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers: h, body: payload, signal });
  if (res.status === 204) return undefined;
  if (!res.ok) throw await parseError(res);
  return res.json();
}

/**
 * An authenticated request that transparently refreshes the id_token once on a 401.
 *
 * If the REFRESH fails, the session is over — the refresh token has expired, been revoked,
 * or the auth instance no longer knows it. Clearing it here is the whole point: the token
 * left behind is dead, but `isSignedIn()` only asks whether one exists, so the app went on
 * believing it was signed in and failed every call with a different confusing message, with
 * no way out but finding the sign-out button. Clearing notifies, and the app navigates.
 *
 * `retry: false` is for a call that sends a 2FA code. The auth API answers a wrong code with
 * the same 401 as a dead token, and retrying it would spend a refresh token and count the one
 * wrong guess twice against the account's lockout. Such a call refreshes first instead.
 */
async function authed(method, url, { retry = true, ...opts } = {}) {
  if (!session.idToken) throw new ApiError({ code: "UNAUTHENTICATED", message: "sign in first", status: 401 });
  // Ask for a new token before the old one dies rather than after. A page opening a board fires
  // several calls at once; letting them all discover the expiry themselves means several
  // refreshes of a single-use token, and all but one of them fail.
  if (expiringSoon() && session.refreshToken) await refresh().catch(() => {});
  try {
    return await raw(method, url, { ...opts, bearer: session.idToken });
  } catch (err) {
    if (retry && err instanceof ApiError && err.status === 401 && session.refreshToken) {
      const had = session.idToken;
      try {
        await refresh();
      } catch (refreshErr) {
        const refused = refreshErr instanceof ApiError && (refreshErr.status === 401 || refreshErr.status === 403);
        // A refresh that could not be sent at all — offline, the auth instance down — says nothing
        // about whether the session is still good. Signing someone out for a dropped connection
        // loses whatever they were in the middle of, so the original failure is what they see.
        if (!refused) throw err;
        // Refused. Someone else may still have spent the token first and left a working one
        // behind — another tab, or a call that raced this one — so what matters is whether the
        // session moved while we waited, not whose refresh won.
        if (session.idToken === had) {
          clearSession();
          throw new ApiError({
            code: "UNAUTHENTICATED",
            message: "Your session expired. Sign in again.",
            status: 401,
          });
        }
      }
      return raw(method, url, { ...opts, bearer: session.idToken });
    }
    throw err;
  }
}

/** Within a minute of expiry — or already past it. An unknown expiry is not "soon": a session
 *  stored before this was recorded keeps working on the 401 path below. */
function expiringSoon() {
  return !!session.expiresAt && Date.now() > session.expiresAt * 1000 - 60_000;
}

/** Forget the session locally. No network call: this is used when the credential is
 *  already known to be dead, and telling the server to revoke it would only fail. */
function clearSession() {
  session = { idToken: null, refreshToken: null, expiresAt: 0, user: null };
  accessChecked = null;
  saveSession(session);
  notify();
}

// --- auth -----------------------------------------------------------------

const authBase = () => `${config.baseUrl}/v1/auth/${seg(config.auth)}`;

/** The instance's public sign-in config: which fields to collect, which methods are on. */
export const authConfig = () => raw("GET", `${authBase()}/config`);

function applyTokens(t) {
  session = { idToken: t.id_token, refreshToken: t.refresh_token, expiresAt: Number(t.expires_at) || 0, user: t.user || session.user };
  accessChecked = null; // a new person, or the same one freshly signed in: check again
  saveSession(session);
  notify();
  return session.user;
}

/**
 * What a first factor came back with: a session, or a 2FA challenge to finish at verifyMfa.
 * Every way in goes through here, so none of them can sign someone in past their second factor.
 */
function signedInOrChallenge(t) {
  if (t.mfa_required) return { mfaRequired: true, mfaToken: t.mfa_token };
  return { user: applyTokens(t) };
}

/** Create an account. Where the instance requires a verified email it answers with no session:
 *  `verificationRequired`, and a code is on its way to finish at emailVerifyConfirm. */
export async function signUp(fields) {
  const t = await raw("POST", `${authBase()}/signup`, { body: fields });
  if (t.verification_required) return { verificationRequired: true };
  return { user: applyTokens(t) };
}

/** Sign in with a password. An account whose email is not confirmed yet is refused with the
 *  code EMAIL_UNVERIFIED — safe to act on, since the password was already right. */
export async function signIn(identifier, password) {
  return signedInOrChallenge(await raw("POST", `${authBase()}/signin`, { body: { identifier, password } }));
}

export const verifyMfa = async (mfaToken, code) =>
  applyTokens(await raw("POST", `${authBase()}/2fa/verify`, { body: { mfa_token: mfaToken, code } }));

/** (Re)send the email-confirmation code. Always resolves: never says whether the account exists. */
export const emailVerifyStart = (identifier) => raw("POST", `${authBase()}/email/verify/start`, { body: { identifier } });

/** Confirm the email with its code, which also signs in — or asks for the 2FA code first. */
export async function emailVerifyConfirm(identifier, code) {
  return signedInOrChallenge(await raw("POST", `${authBase()}/email/verify/confirm`, { body: { identifier, code } }));
}

/**
 * Sign in with a passkey. With an identifier the browser offers that account's passkeys; without
 * one, any passkey it holds for this site. A passkey is a whole sign-in by itself: no 2FA step.
 */
export async function passkeySignIn(identifier = "") {
  const start = await raw("POST", `${authBase()}/passkey/login/start`, { body: identifier ? { identifier } : {} });
  const cred = await navigator.credentials.get({ publicKey: requestOptions(start.options) });
  if (!cred) throw new DOMException("no passkey chosen", "NotAllowedError");
  const t = await raw("POST", `${authBase()}/passkey/login/finish`, { body: { response: assertionJSON(cred), state: start.state } });
  return { user: applyTokens(t) };
}

// --- the signed-in account's own security ------------------------------------

/** The account as the auth instance has it now — `totpEnabled`, `emailVerified` — not as it was
 *  when this session's token was minted. */
export const me = async () => (await authed("GET", `${authBase()}/me`)).user;

/** Stage a 2FA secret. Returns `{ secret, otpauth_uri }`, shown once; 2FA is on only after totpConfirm. */
export const totpStart = () => authed("POST", `${authBase()}/2fa/totp/start`, { body: {} });
export const totpConfirm = (code) => authed("POST", `${authBase()}/2fa/totp/confirm`, { body: { code }, retry: false });
export const totpDisable = (code) => authed("POST", `${authBase()}/2fa/totp/disable`, { body: { code }, retry: false });

export const passkeyList = async () => (await authed("GET", `${authBase()}/passkeys`)).passkeys || [];
export const passkeyRemove = (credId) => authed("DELETE", `${authBase()}/passkeys/${seg(credId)}`);

/**
 * Add a passkey for this browser or device. On an account with 2FA on, a passkey would sign in
 * without the second factor, so adding one takes a current code — refused as TOTP_REQUIRED
 * without it.
 */
export async function passkeyAdd(totpCode = "") {
  const start = await authed("POST", `${authBase()}/passkey/register/start`, { body: totpCode ? { totp_code: totpCode } : {}, retry: false });
  const cred = await navigator.credentials.create({ publicKey: createOptions(start.options) });
  if (!cred) throw new DOMException("no passkey made", "NotAllowedError");
  return authed("POST", `${authBase()}/passkey/register/finish`, { body: { response: registrationJSON(cred), state: start.state }, retry: false });
}

/** Start passwordless sign-in. Always resolves — the server never reveals whether the
 *  account exists. */
export const passwordlessStart = (identifier) =>
  raw("POST", `${authBase()}/passwordless/start`, { body: { identifier } });

export async function passwordlessVerify(identifier, code) {
  return signedInOrChallenge(await raw("POST", `${authBase()}/passwordless/verify`, { body: { identifier, code } }));
}

/**
 * Trade the refresh token for a new pair — once at a time.
 *
 * The refresh token is SINGLE USE and rotates: spending it returns a new one and kills the old.
 * So two refreshes with the same token cannot both succeed, and the loser used to clear the
 * session — which is what an hour-old page full of parallel calls does every time. Everyone who
 * asks while one is in flight waits for that one instead of starting another.
 */
let refreshing = null;

export function refresh() {
  if (refreshing) return refreshing;
  if (!session.refreshToken) return Promise.reject(new ApiError({ code: "UNAUTHENTICATED", message: "no refresh token", status: 401 }));
  refreshing = (async () => {
    try {
      const t = await raw("POST", `${authBase()}/token/refresh`, { body: { refresh_token: session.refreshToken } });
      session = { ...session, idToken: t.id_token, refreshToken: t.refresh_token, expiresAt: Number(t.expires_at) || 0 };
      saveSession(session);
      notify();
      return session.idToken;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

export async function signOut() {
  const rt = session.refreshToken;
  clearSession();
  if (rt) {
    try {
      await raw("POST", `${authBase()}/signout`, { body: { refresh_token: rt } });
    } catch {
      /* best effort — local state is already cleared */
    }
  }
}

// --- datastore (read-only, identity-scoped) -------------------------------

const dsCol = (collection) =>
  `${config.baseUrl}/v1/datastore/${seg(config.datastore)}/ns/${seg(config.namespace)}/col/${seg(collection)}`;

/** Query a collection. The backend ANDs `owner_uid = you` into `where` before it runs,
 *  so there is nothing to add here and no way to ask for someone else's rows. */
export const query = (collection, req = {}, { signal } = {}) => authed("POST", `${dsCol(collection)}/query`, { body: req, signal });

/** Grouped counts, scoped by the same row rules as a query — so the board can say how many
 *  duties a column really holds without reading them. */
export const aggregate = (collection, req = {}, { signal } = {}) =>
  authed("POST", `${dsCol(collection)}/aggregate`, { body: req, signal });

/** Point-read by key. Only rows you may read come back. */
export const getDocs = (collection, keys, { signal } = {}) =>
  authed("POST", `${dsCol(collection)}/documents/get`, { body: { keys }, signal });

// --- the function ---------------------------------------------------------

/**
 * This tab's id, for one page load.
 *
 * It rides along on every write and comes back on the live event that write produces, so
 * the tab can tell its own echo from someone else's change. Without it, doing anything
 * costs two rounds of reads: one to see the result, and another when the event arrives to
 * say what you already know. It identifies a tab, never a person, and nothing but this
 * tab ever compares it.
 */
export const ORIGIN_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);

/** Call a DutyBoard endpoint as the signed-in person. Every write goes through here. */
export const api = (path, body = {}, { signal } = {}) =>
  authed("POST", `${config.api}${path}`, { body, signal, headers: { "x-dutyboard-origin": ORIGIN_ID } });

/**
 * Make sure the token in hand can read the boards this person is on — once per page load,
 * before the first direct read.
 *
 * Reads of a board go straight to the datastore, and the rules there let a MEMBER in through a
 * `boards` claim on their account. That claim is written by the function when someone is added,
 * but a token carries the claims it was issued with, so it can be up to an hour behind. The
 * function knows the truth; this asks it, and refreshes the token when the answer is that it
 * is out of date. Without it a person added to a board would open it and see nothing until
 * their token happened to expire.
 *
 * It is also what keeps OWNERS reading: a rule that names a claim the account does not have
 * refuses the whole read, so an account made before sharing existed has to be given the claim
 * before its first query.
 *
 * Shared by concurrent callers — the router and a view mounting at the same moment make one
 * request, not two. A failure is not fatal: the page carries on, and a board shared with this
 * person may be empty until the next load.
 */
let accessChecked = null;

export function ensureAccess({ force = false } = {}) {
  if (!session.idToken) return Promise.resolve();
  if (accessChecked && !force) return accessChecked;
  accessChecked = (async () => {
    try {
      const res = await api("/me/access");
      if (res && res.refresh && session.refreshToken) await refresh();
    } catch {
      /* see above — an enhancement to reads, never a reason the page fails to draw */
    }
  })();
  return accessChecked;
}

/**
 * PUT a file to a signed upload URL, reporting progress.
 *
 * Not one of our endpoints: no Authorization header (the signature IS the credential), and
 * the headers the mint handed back have to be sent exactly — they are signed in, and a
 * missing content-type fails the signature rather than the upload.
 *
 * XHR rather than fetch, for the one thing fetch still cannot do: tell you how far a 40MB
 * video has got.
 */
export function putSigned(url, headers, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    for (const [k, v] of Object.entries(headers || {})) {
      // content-length is set by the browser from the body and is refused as a header.
      if (k.toLowerCase() !== "content-length") xhr.setRequestHeader(k, v);
    }
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`upload failed (${xhr.status})${xhr.responseText ? ": " + xhr.responseText.slice(0, 200) : ""}`));
    xhr.onerror = () => reject(new Error("upload failed: the browser could not reach storage"));
    xhr.send(file);
  });
}

// --- live -----------------------------------------------------------------

/**
 * Subscribe to board/duty events and call `onEvent` for each.
 *
 * The subscriber token is minted by the FUNCTION, not by the browser against the auth
 * instance: the question "may this person watch this board" needs a project lookup, which
 * a row rule cannot express. Events carry only an id and a status; the page re-reads
 * through the access-controlled datastore path, so an event can never show a duty the
 * reader is not allowed to see.
 *
 * Live is an enhancement. If the channel instance is missing or the socket will not stay
 * up, the board still works — it just stops updating on its own.
 */
export function subscribeLive({ projectId, dutyIds = [], mint = null, mintWith = null }, onEvent, onState) {
  // A token the caller already has — `/board/open` hands one back with the board, so the
  // first connection costs no request of its own. Reconnects mint their own below, which
  // is what the endpoint stays for.
  let firstMint = mint;
  let ws = null;
  let closed = false;
  let attempt = 0;
  let timer = null;
  const setState = (s) => onState && onState(s);

  async function connect() {
    if (closed) return;
    setState("connecting");
    let minted = firstMint;
    firstMint = null;
    if (!minted) {
      try {
        // `mintWith` is for a channel that is not a board's — a person's own, say.
        minted = mintWith ? await mintWith() : await api("/live/token", { project_id: projectId, duty_ids: dutyIds });
      } catch {
        setState("off");
        return scheduleReconnect();
      }
    }

    // The path from the mint, the origin we were configured with, and the token in the
    // subprotocol unless the server is too old to read it there (see livesocket.js).
    const { url, protocols } = socketTarget(minted, config.baseUrl, `/v1/channel/${seg(config.channel)}/subscribe`);

    try {
      ws = new WebSocket(url, protocols);
    } catch {
      return scheduleReconnect();
    }
    ws.onopen = () => {
      attempt = 0;
      setState("live");
      ws.send(JSON.stringify({ type: "subscribe", channels: minted.channels }));
    };
    ws.onmessage = (ev) => {
      let frame;
      try {
        frame = JSON.parse(typeof ev.data === "string" ? ev.data : "");
      } catch {
        return;
      }
      // A delivery is a plain `{channel, data, ts}` frame; control acks carry a `type`.
      if (frame && typeof frame.channel === "string" && frame.type === undefined) {
        // The echo of this tab's own write. It already reloaded when the call returned;
        // refreshing again would read the same rows a second time to no effect.
        if (frame.data && frame.data.o === ORIGIN_ID) return;
        onEvent(frame);
      }
    };
    ws.onclose = () => {
      if (!closed) scheduleReconnect();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
  }

  function scheduleReconnect() {
    if (closed || timer) return;
    attempt++;
    setState("reconnecting");
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, Math.min(500 * 2 ** (attempt - 1), 15000));
  }

  connect();

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      setState("closed");
      try {
        ws && ws.close();
      } catch {
        /* ignore */
      }
    },
  };
}
