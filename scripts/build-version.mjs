// Public build inputs shared by every artifact. No runtime environment or credentials are embedded.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export function buildVersion(explicit, env = process.env) {
  const value = explicit ?? env.DUTYBOARD_BUILD_VERSION ?? JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  // Canonical release numbers keep filenames, Go ldflags and Windows resources safe and identical.
  if (typeof value !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
      || value.split(".").some(n => Number(n) > 65535)) {
    throw new Error("Build version must be major.minor.patch, with each Windows version field between 0 and 65535");
  }
  return value;
}

export function releaseTrack(env = process.env) {
  const track = env.DUTYBOARD_RELEASE_TRACK ?? "site";
  if (!["site", "cli"].includes(track)) throw new Error("DUTYBOARD_RELEASE_TRACK must be site or cli");
  return track;
}

export function buildInfo(explicit, env = process.env) {
  return { version: buildVersion(explicit, env), track: releaseTrack(env) };
}

// Packaging cannot silently label an old function or console as the new build.
export function checkBuildInfo(path, expected = buildInfo()) {
  const actual = JSON.parse(readFileSync(path, "utf8"));
  if (actual.version !== expected.version || actual.track !== expected.track) {
    throw new Error(`Build stamp mismatch in ${path}; rebuild the function and console with the selected build inputs`);
  }
}

export function checkCLIAssets(version) {
  const track = releaseTrack();
  const file = new URL("../cli/internal/assets/web/VERSION", import.meta.url);
  if (existsSync(file) && readFileSync(file, "utf8").trim() !== version) {
    throw new Error("Staged CLI assets have a different version; rebuild and stage with the selected build inputs");
  }
  const stamp = new URL("../cli/internal/assets/web/console/build-info.json", import.meta.url);
  if (existsSync(stamp)) checkBuildInfo(stamp, { version, track });
}

// GoReleaser supplies its tag-derived version only as the fallback. Validate before Go sees ldflags.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const version = buildVersion(process.env.DUTYBOARD_BUILD_VERSION ?? process.argv[2]);
  releaseTrack();
  checkCLIAssets(version);
}
