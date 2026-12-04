#!/usr/bin/env node
// The console's side of checking each deploy (docs/design/post-deploy.md, piece 4).
//
// `profileDraft` and `profilePayload` (app/src/lib/runners.js) carry `deploy.check_after`, `check_note` and
// `secrets` both ways, and what the form sends is what the function stores (`mergeProfile`); the secrets go
// only with a deploy command. `withoutDeployChecks` names the machines too old to hold a complete. The
// labels for a duty waiting on its deploy (app/src/lib/duties.js).
import assert from "node:assert/strict";
import { MAX_DEPLOY_SECRETS, profileDraft, profilePayload, withoutDeployChecks } from "../app/src/lib/runners.js";
import { deployingNote, dutyStatusLabel, isDeploying, statusLabel } from "../app/src/lib/duties.js";
import { MAX_DEPLOY_SECRETS as FUNCTION_MAX_DEPLOY_SECRETS, mergeProfile } from "../functions/src/profile.js";

const declared = [
  { name: "DEPLOY_TOKEN", as: "env", note: "" },
  { name: "SSH_KEY", as: "file", note: "" },
  { name: "SENTRY_DSN", as: "env", note: "" },
];
const stored = {
  repo_url: "git@github.com:example/site.git",
  secrets: declared,
  deploy: { method: "command", command: "npm run deploy", check_after: true, check_note: "https://example.com/health says ok", secrets: ["DEPLOY_TOKEN", "SSH_KEY"] },
};

// Read into the form.
const draft = profileDraft(stored);
assert.equal(draft.deploy_check_after, true);
assert.equal(draft.deploy_check_note, "https://example.com/health says ok");
assert.deepEqual(draft.deploy_secrets, ["DEPLOY_TOKEN", "SSH_KEY"]);
assert.notEqual(draft.deploy_secrets, stored.deploy.secrets, "the draft's list is its own, so editing it leaves the read profile alone");

// A board that has never set them reads as off, empty and none.
const blank = profileDraft({ deploy: { method: "ci", workflows: ["deploy.yml"] } });
assert.equal(blank.deploy_check_after, false);
assert.equal(blank.deploy_check_note, "");
assert.deepEqual(blank.deploy_secrets, []);
assert.deepEqual(profileDraft().deploy_secrets, [], "a board being made starts with none");
const blankDeploy = profilePayload(blank).profile.deploy;
assert.equal(blankDeploy.check_after, false);
assert.equal(blankDeploy.check_note, "");
assert.deepEqual(blankDeploy.secrets, []);

// Sent back: what the form shows, trimmed, and stored as sent.
draft.deploy_check_note = "  The sign-in page loads.\n";
draft.deploy_secrets = ["SSH_KEY", "SENTRY_DSN"];
const sent = profilePayload(draft).profile.deploy;
assert.equal(sent.check_after, true);
assert.equal(sent.check_note, "The sign-in page loads.");
assert.deepEqual(sent.secrets, ["SSH_KEY", "SENTRY_DSN"]);
const saved = mergeProfile(stored, { deploy: sent }).deploy;
assert.equal(saved.check_after, true);
assert.equal(saved.check_note, "The sign-in page loads.");
assert.deepEqual(saved.secrets, ["SSH_KEY", "SENTRY_DSN"]);
assert.deepEqual(profileDraft({ ...stored, deploy: saved }).deploy_secrets, ["SSH_KEY", "SENTRY_DSN"], "a reload shows what was saved");

// Unticking is sent as false, not left out: left out, the function would keep the stored `true`.
draft.deploy_check_after = false;
const off = profilePayload(draft).profile.deploy;
assert.equal(off.check_after, false);
assert.equal(mergeProfile(stored, { deploy: off }).deploy.check_after, false);
draft.deploy_check_after = true;

// The secrets go with a deploy command only, as the command does: another method sends none.
for (const method of ["ci", "ci-dispatch", "altengine", "none"]) {
  const other = { ...draft, deploy_method: method };
  assert.deepEqual(profilePayload(other).profile.deploy.secrets, [], method);
  assert.deepEqual(mergeProfile(stored, { deploy: profilePayload(other).profile.deploy }).deploy.secrets, [], method);
  assert.equal(profilePayload(other).profile.deploy.check_after, true, `${method} keeps the board-wide box`);
}

// The form's cap is the function's.
assert.equal(MAX_DEPLOY_SECRETS, FUNCTION_MAX_DEPLOY_SECRETS);

// A name the board does not declare is refused by the function, so the form only offers declared ones.
assert.throws(
  () => mergeProfile(stored, { deploy: profilePayload({ ...draft, deploy_secrets: ["NOT_DECLARED"] }).profile.deploy }),
  (err) => err.status === 400 && err.message.includes("NOT_DECLARED"),
);

// Machines that do not report `deploy_checks` are named; one that reports it, or has not reported at all, is not.
const item = (key) => ({ key, label: key, state: "ok", needed: false });
const machines = [
  { machine_id: "m1", name: "old-laptop", readiness: { items: [item("git"), item("board_secrets")] } },
  { machine_id: "m2", name: "new-laptop", readiness: { items: [item("git"), item("deploy_checks")] } },
  { machine_id: "m3", name: "just-paired", readiness: null },
  { machine_id: "m4", name: "empty-report", readiness: {} },
];
assert.deepEqual(withoutDeployChecks(machines).map((m) => m.name), ["old-laptop", "empty-report"]);
assert.deepEqual(withoutDeployChecks(undefined), []);

// A duty held for its deploy reads as Deploying; any other Blocked duty does not.
const waiting = { status: "blocked", waiting_on: "deploy", wake_at: Date.UTC(2026, 11, 4, 15, 30) };
assert.equal(isDeploying(waiting), true);
assert.equal(dutyStatusLabel(waiting), "Deploying");
assert.equal(isDeploying({ status: "blocked" }), false);
assert.equal(dutyStatusLabel({ status: "blocked" }), statusLabel("blocked"));
assert.equal(isDeploying({ status: "queued", waiting_on: "deploy" }), false, "a woken duty is not waiting any more");
assert.equal(dutyStatusLabel({ status: "done" }), "Done");
assert.equal(
  deployingNote(waiting),
  `Landed; waiting for its deploy before it is done. If the machine following it does not report back, it is woken at ${new Date(waiting.wake_at).toLocaleString()}.`,
);

console.log("deploy-settings-check: ok");
