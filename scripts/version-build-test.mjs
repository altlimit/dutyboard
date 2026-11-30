#!/usr/bin/env node
// Artifact integration test; restores default artifacts so subsequent local builds stay usable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = new URL("..", import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), "version-build-"));
const run = (cmd, args, env) => execFileSync(cmd, args, { cwd: root, env, stdio: "pipe" });
function build(env) {
  run(process.execPath, ["functions/build.mjs"], env);
  run(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build:app"], env);
  run(process.execPath, ["scripts/build-deploy.mjs"], env);
  run(process.execPath, ["scripts/stage-cli-assets.mjs"], env);
}
try {
  for (const [version, track] of [["2.123.0", "cli"], ["2.45.0", "site"]]) {
    const env = { ...process.env, DUTYBOARD_BUILD_VERSION: version, DUTYBOARD_RELEASE_TRACK: track };
    build(env);
    for (const path of ["app/dist/build-info.json", "functions/dist/build-info.json"]) assert.deepEqual(JSON.parse(readFileSync(join(root, path))), { version, track });
    const consoleCode = readdirSync(join(root, "app/dist/assets")).filter(n => n.endsWith(".js")).map(n => readFileSync(join(root, "app/dist/assets", n), "utf8")).join("\n");
    assert.ok(consoleCode.includes(JSON.stringify(version)), "console code carries selected version");
    assert.throws(() => run(process.execPath, ["scripts/build-cli.mjs", "-o", join(tmp, "bad")], { ...env, DUTYBOARD_BUILD_VERSION: "2.999.0" }), /Staged CLI assets/, "refuse binary and asset mismatch");
    assert.equal(JSON.parse(readFileSync(join(root, "dist/deploy/altengine.json"))).version, version);
    assert.equal(readFileSync(join(root, "cli/internal/assets/web/VERSION"), "utf8").trim(), version);
    const fn = (await import(pathToFileURL(join(root, "functions/dist/bundle.js")) + `?${track}`)).default;
    const health = await fn.fetch(new Request("http://test/health"), { datastore: {} });
    assert.equal((await health.json()).version, version);
    if (track === "cli") {
      const release = await fn.fetch(new Request("http://test/release"), {});
      assert.equal((await release.json()).update_available, false);
    }
    const bin = join(tmp, "dutyboard");
    run(process.execPath, ["scripts/build-cli.mjs", "-o", bin], env);
    assert.equal(run(bin, ["--version"], env).toString().trim(), `dutyboard ${version}`);
    console.log(`${track} ${version}: function health, console, manifest, staged VERSION and CLI ldflags agree.`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
  const env = { ...process.env };
  delete env.DUTYBOARD_BUILD_VERSION; delete env.DUTYBOARD_RELEASE_TRACK;
  build(env);
}
