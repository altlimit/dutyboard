#!/usr/bin/env node
// Focused public release contract on an already provisioned local emulator.
import assert from "node:assert/strict";
import { buildInfo } from "./build-version.mjs";
const base = process.env.ALTENGINE_URL || "http://127.0.0.1:9191";
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/, "emulator only");
const api = `${base}/fn/dutyboard/board`;
const stamp = buildInfo();
const health = await fetch(`${api}/health`).then(r => r.json());
assert.equal(health.ok, true);
assert.equal(health.version, stamp.version);
const res = await fetch(`${api}/release`);
assert.equal(res.status, 200, "public without credentials");
const status = await res.json();
assert.deepEqual(Object.keys(status).sort(), ["app", "checked_at", "current", "latest", "manifest_url", "update_available"]);
assert.equal(status.current, health.version);
assert.equal(typeof status.update_available, "boolean");
if (stamp.track === "cli") {
  assert.equal(status.latest, null);
  assert.equal(status.update_available, false);
}
console.log(`Emulator release passed: ${stamp.track} ${stamp.version}, public shape and health agreement.`);
