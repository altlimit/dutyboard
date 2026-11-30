// Console and function are one product. Machine CLI versions advance independently.

import { config } from "../config.js";

/** This product's selected build version; package.json is the default. */
export const CONSOLE_VERSION = typeof __DUTYBOARD_VERSION__ === "string" ? __DUTYBOARD_VERSION__ : "dev";

let asked = null;

/**
 * What the board function reports, from its own `/health` — no credential, so this works on a
 * console nobody has signed into yet. Asked once per page load; a failure answers "" rather than
 * throwing, because not knowing a version is never a reason for a page to fail to draw.
 */
export function serviceVersion() {
  if (asked) return asked;
  asked = fetch(`${config.api}/health`)
    .then((res) => (res.ok ? res.json() : null))
    .then((body) => (body && body.ok ? String(body.version || "") : ""))
    .catch(() => "");
  return asked;
}

/** DutyBoard's manifest: the newest release, which every deployment made from it upgrades from. */
export const MANIFEST_URL = "https://www.dutyboard.com/deploy/latest/altengine.json";

/**
 * altengine's deploy page for DutyBoard. Whoever opens it signs in and deploys as themselves. `app` is
 * the deployment to upgrade — config.app, for a console deployed from the link — and "" makes one.
 */
export const deployLink = (app = "") =>
  `https://console.altengine.net/deploy?manifest=${encodeURIComponent(MANIFEST_URL)}${app ? `&name=${encodeURIComponent(app)}` : ""}`;

let releaseAsked = null;

/**
 * Whether a newer DutyBoard is out: the board function's `/release`, which reads the newest version
 * from DutyBoard's site (the console cannot — the site sends no CORS headers). Asked once per page
 * load; null when it cannot say, which is never a reason to show anything.
 */
export function releaseStatus() {
  if (releaseAsked) return releaseAsked;
  releaseAsked = fetch(`${config.api}/release`)
    .then((res) => (res.ok ? res.json() : null))
    .then((body) => (body && typeof body.current === "string" ? body : null))
    .catch(() => null);
  return releaseAsked;
}

/** Compare only the console and its function, never a machine against the hosted product. */
export const differs = (a, b) => !!a && !!b && a !== b && a !== "dev" && b !== "dev";
