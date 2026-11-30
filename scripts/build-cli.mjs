#!/usr/bin/env node
// Build the CLI with the same selected version as its staged local-emulator assets.
import { execFileSync } from "node:child_process";
import { buildVersion, checkCLIAssets } from "./build-version.mjs";
const version = buildVersion();
checkCLIAssets(version);
execFileSync("go", ["build", "-ldflags", `-X github.com/altlimit/dutyboard/cli/internal/app.Version=${version}`, ...process.argv.slice(2), "./cmd/dutyboard"], {
  cwd: new URL("../cli", import.meta.url), stdio: "inherit",
});
