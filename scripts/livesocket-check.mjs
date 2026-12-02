#!/usr/bin/env node
// Where the console and the smoke scripts open a live socket, and how they carry its token.
//
//   node scripts/livesocket-check.mjs
//
// The two mint shapes are altengine's: `ws_endpoint` + `protocols` (hosted, emulator 0.2.32 on) and
// `ws_url` alone (older emulators). Getting this wrong is silent — the board just stops updating.

import assert from "node:assert/strict";
import { socketTarget } from "../app/src/lib/livesocket.js";

const FALLBACK = "/v1/channel/dutyboard-live/subscribe";
const TOKEN = "eyJ.payload.sig";

// Hosted: the server advertises where and how. The token stays out of the URL even though the
// deprecated `ws_url` beside it carries one.
{
  const minted = {
    token: TOKEN,
    ws_endpoint: "wss://channel.example/v1/channel/inst-1/subscribe",
    protocols: ["altengine.v1", `altengine.token.${TOKEN}`],
    ws_url: `wss://channel.example/v1/channel/inst-1/subscribe?token=${TOKEN}`,
  };
  const got = socketTarget(minted, "https://api.altengine.net", FALLBACK);
  assert.deepEqual(got, { url: "wss://api.altengine.net/v1/channel/inst-1/subscribe", protocols: minted.protocols });
  assert.ok(!got.url.includes(TOKEN), "the token is never put in the URL when the server names an endpoint");
}

// An endpoint with no protocols listed: the token rides in the subprotocol altengine reads.
assert.deepEqual(socketTarget({ token: TOKEN, ws_endpoint: "ws://0.0.0.0:9191/v1/channel/x/subscribe" }, "http://127.0.0.1:9191", FALLBACK), {
  url: "ws://127.0.0.1:9191/v1/channel/x/subscribe",
  protocols: ["altengine.v1", `altengine.token.${TOKEN}`],
});

// The registered emulator (0.2.23): only `ws_url`, which reads the token from the query and answers no
// subprotocol — so none may be offered, or the browser fails the handshake.
assert.deepEqual(
  socketTarget({ token: TOKEN, ws_url: `ws://127.0.0.1:9191/v1/channel/dutyboard-live/subscribe?token=${TOKEN}` }, "http://localhost:9191/", FALLBACK),
  { url: `ws://localhost:9191/v1/channel/dutyboard-live/subscribe?token=${TOKEN}`, protocols: [] },
);
assert.deepEqual(socketTarget({ token: TOKEN, ws_url: "ws://127.0.0.1:9191/v1/channel/x/subscribe" }, "http://127.0.0.1:9191", FALLBACK), {
  url: `ws://127.0.0.1:9191/v1/channel/x/subscribe?token=${TOKEN}`,
  protocols: [],
});

// Neither named, or the endpoint unreadable: the path we can build, with the subprotocol.
const built = { url: "wss://api.example/v1/channel/dutyboard-live/subscribe", protocols: ["altengine.v1", `altengine.token.${TOKEN}`] };
assert.deepEqual(socketTarget({ token: TOKEN }, "https://api.example", FALLBACK), built);
assert.deepEqual(socketTarget({ token: TOKEN, ws_endpoint: "http://[" }, "https://api.example", FALLBACK), built);
assert.deepEqual(socketTarget({ token: TOKEN, protocols: [], ws_endpoint: "" }, "https://api.example", FALLBACK), built);

console.log("  ✓ live sockets dial what the server advertises, and the query token only for an old emulator");
