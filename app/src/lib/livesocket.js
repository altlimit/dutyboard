// Where a live socket dials, and how it carries its token.
//
// A channel token mint answers in one of two shapes, depending on the altengine release:
//
//   ws_endpoint + protocols  hosted, and the emulator from 0.2.32. The token rides in the
//                            `altengine.token.<token>` subprotocol beside `altengine.v1`, which is
//                            what the server answers with. A browser cannot set an Authorization
//                            header on a socket, so this is its only way that keeps the token out
//                            of the URL.
//   ws_url only              the emulator before 0.2.32 (the board registers 0.2.23). It reads the
//                            token from the query alone and answers no subprotocol, so a socket
//                            that offers one is failed by the browser.
//
// Newer servers send both, and `ws_url` is deprecated (`?token=` may stop working after 31 January
// 2027), so it is used only when there is no `ws_endpoint`, as altengine's own SDKs do. A token in a
// URL can reach access logs, which is why it is never preferred.
//
// Plain ESM with no browser globals: the smoke scripts dial through it too.

const WS_PROTOCOL = "altengine.v1";
const WS_TOKEN_PROTOCOL_PREFIX = "altengine.token.";

/**
 * The URL and subprotocols to open a socket with, for a mint response.
 *
 * The PATH (and, for `ws_url`, the query) comes from the mint, the origin from `base`. A mint's host is
 * the server's idea of where it lives, which is not always where the caller can reach it: an emulator
 * hands back its own bind address, and a deployment behind a tunnel or a port-forward has the same
 * problem. `base` is the origin every other call just succeeded against.
 *
 * `fallbackPath` is the subscribe path to use when the mint names none at all.
 */
export function socketTarget(minted, base, fallbackPath) {
  const origin = String(base).replace(/^http/, "ws");
  const endpoint = parsed(minted.ws_endpoint, origin);
  if (endpoint) {
    const protocols = Array.isArray(minted.protocols) && minted.protocols.length ? minted.protocols : tokenProtocols(minted.token);
    return { url: new URL(endpoint.pathname, origin).toString(), protocols };
  }
  const legacy = parsed(minted.ws_url, origin);
  if (legacy) {
    const url = new URL(legacy.pathname + legacy.search, origin);
    if (!url.searchParams.has("token")) url.searchParams.set("token", minted.token);
    return { url: url.toString(), protocols: [] };
  }
  return { url: new URL(fallbackPath, origin).toString(), protocols: tokenProtocols(minted.token) };
}

const tokenProtocols = (token) => [WS_PROTOCOL, WS_TOKEN_PROTOCOL_PREFIX + token];

function parsed(value, origin) {
  if (typeof value !== "string" || !value) return null;
  try {
    return new URL(value, origin);
  } catch {
    return null;
  }
}
