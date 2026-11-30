import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInfo, buildVersion, releaseTrack, checkBuildInfo } from "./build-version.mjs";
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
assert.equal(buildVersion(undefined, {}), pkg.version);
assert.equal(buildVersion(undefined, { DUTYBOARD_BUILD_VERSION: "2.123.0" }), "2.123.0");
assert.equal(buildVersion("2.456.0", { DUTYBOARD_BUILD_VERSION: "bad" }), "2.456.0", "explicit desktop version wins");
for (const version of ["", "v2.1.0", "2.1", "2.01.0", "2.1.0-rc.1", "2.1.0+meta", " 2.1.0", "2.1.0\n", "2.65536.0", "65536.0.0", "2.0.65536", "2.1.0 -X injected", "$(touch /tmp/injected)", "../2.1.0"]) {
  assert.throws(() => buildVersion(undefined, { DUTYBOARD_BUILD_VERSION: version }), /Build version/);
}
assert.equal(buildVersion("65535.65535.65535"), "65535.65535.65535");
assert.equal(releaseTrack({}), "site");
assert.equal(releaseTrack({ DUTYBOARD_RELEASE_TRACK: "cli" }), "cli");
assert.throws(() => releaseTrack({ DUTYBOARD_RELEASE_TRACK: "" }));
const dir = mkdtempSync(join(tmpdir(), "build-stamp-"));
try {
  const file = join(dir, "build-info.json");
  const stamp = buildInfo("2.90.0", { DUTYBOARD_RELEASE_TRACK: "cli" });
  writeFileSync(file, JSON.stringify(stamp));
  checkBuildInfo(file, stamp);
  assert.throws(() => checkBuildInfo(file, { ...stamp, version: "2.91.0" }), /mismatch/);
  assert.throws(() => checkBuildInfo(file, { ...stamp, track: "site" }), /mismatch/);
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log("build versions passed: defaults, override, explicit precedence, unsafe values, Windows bounds, track and stale stamps.");
