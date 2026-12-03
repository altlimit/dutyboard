#!/usr/bin/env node
// Deploy settings in a board's profile (docs/design/deploy-watch.md, piece 1).
//
// The function (functions/src/profile.js): `deploy.workflows` and the `deploy.workflow` older daemons
// read, by the four rules of `mergeProfile`; what a workflow entry may be; `repos[].deploy` validated
// when sent, kept by name when not, and none for a repository it does not know; a setup duty recording
// `deploy` only for a repository the owner named; a stored profile from before the list read back as it
// was; and the `board_profile_propose` schema naming both.
import assert from "node:assert/strict";
import { mergeProfile, profileView, proposeProfile, MAX_WORKFLOWS } from "../functions/src/profile.js";
import { handleMcp } from "../functions/src/mcp.js";
import { testStore } from "./test-store.mjs";

const NONE = { method: "none", workflows: [], command: "" };
const deployOf = (stored, deploy) => mergeProfile(stored, { deploy }).deploy;
const workflowsOf = (stored, deploy) => {
  const d = deployOf(stored, deploy);
  return { workflow: d.workflow, workflows: d.workflows };
};
const refused = (stored, input, field) => assert.throws(() => mergeProfile(stored, input), (err) => err.status === 400 && err.message.includes(field), JSON.stringify(input));

// Rule 1: `workflows` sent is the list, and `workflow` is its first; a `workflow` beside it is ignored.
const two = { method: "ci", workflows: ["deploy-site.yml", "release.yml"] };
assert.deepEqual(workflowsOf(null, two), { workflow: "deploy-site.yml", workflows: ["deploy-site.yml", "release.yml"] });
assert.deepEqual(workflowsOf(null, { ...two, workflow: "other.yml" }), { workflow: "deploy-site.yml", workflows: ["deploy-site.yml", "release.yml"] });
assert.deepEqual(workflowsOf({ deploy: two }, { method: "ci", workflows: [] }), { workflow: "", workflows: [] }, "an empty list clears both");
assert.deepEqual(workflowsOf(null, { method: "ci", workflows: [" deploy.yml "] }), { workflow: "deploy.yml", workflows: ["deploy.yml"] }, "entries are trimmed");

// Rule 2: an older console tab or setup prompt re-sends the `workflow` it read, which is the stored first:
// the list it never knew of stays, whole and in order.
const stored = mergeProfile(null, { deploy: two });
assert.deepEqual(workflowsOf(stored, { method: "ci", workflow: "deploy-site.yml" }), { workflow: "deploy-site.yml", workflows: ["deploy-site.yml", "release.yml"] });
assert.deepEqual(workflowsOf(stored, { method: "ci-dispatch", workflow: " deploy-site.yml " }), { workflow: "deploy-site.yml", workflows: ["deploy-site.yml", "release.yml"] }, "compared once trimmed");
const kept = deployOf(stored, { method: "ci", workflow: "deploy-site.yml" });
kept.workflows.push("changed.yml");
assert.deepEqual(stored.deploy.workflows, ["deploy-site.yml", "release.yml"], "the kept list is a copy, not the stored array");

// Rule 3: a `workflow` that differs from the stored first, or with nothing stored, is the whole list.
assert.deepEqual(workflowsOf(stored, { method: "ci", workflow: "release.yml" }), { workflow: "release.yml", workflows: ["release.yml"] }, "the second entry is not the first");
assert.deepEqual(workflowsOf(stored, { method: "ci", workflow: "deploy.yml" }), { workflow: "deploy.yml", workflows: ["deploy.yml"] });
assert.deepEqual(workflowsOf(null, { method: "ci", workflow: "deploy.yml" }), { workflow: "deploy.yml", workflows: ["deploy.yml"] });
assert.deepEqual(workflowsOf({ deploy: { method: "ci", workflow: "deploy.yml" } }, { method: "ci", workflow: "deploy.yml" }), { workflow: "deploy.yml", workflows: ["deploy.yml"] }, "a profile from before the list gains it on its next save");
assert.deepEqual(workflowsOf(stored, { method: "ci", workflow: "" }), { workflow: "", workflows: [] }, "an empty `workflow` clears both");

// Rule 4: neither sent, both empty — as `workflow` was when left out. `deploy` is still replaced whole.
assert.deepEqual(workflowsOf(stored, { method: "command", command: "make deploy" }), { workflow: "", workflows: [] });
assert.deepEqual(workflowsOf(null, {}), { workflow: "", workflows: [] });

// The rest of `deploy` is as it was: the owner's targets stay unless named, and a save without `deploy`
// leaves all of it alone.
const targets = mergeProfile(null, { deploy: { ...two, altengine_targets: [{ kind: "static", instance: "site" }] } });
assert.deepEqual(deployOf(targets, { method: "ci", workflow: "deploy-site.yml" }).altengine_targets, [{ kind: "static", instance: "site" }]);
assert.deepEqual(mergeProfile(stored, { description: "Unrelated" }).deploy, stored.deploy);

// A workflow entry: required, at most 200 characters, no control characters, no leading `-`, at most five,
// and no two alike by file name. `deploy.workflow` by the same rule, though it may be empty.
const six = Array.from({ length: MAX_WORKFLOWS + 1 }, (_, i) => `w${i}.yml`);
assert.equal(MAX_WORKFLOWS, 5);
assert.equal(deployOf(null, { method: "ci", workflows: six.slice(0, 5) }).workflows.length, 5, "five is allowed");
refused(null, { deploy: { method: "ci", workflows: six } }, "'profile.deploy.workflows' may have at most 5 entries");
refused(null, { deploy: { method: "ci", workflows: ["deploy.yml", "release.yml", "deploy.yml"] } }, "names 'deploy.yml' twice");
refused(null, { deploy: { method: "ci", workflows: ["deploy.yml", ".github/workflows/deploy.yml"] } }, "names 'deploy.yml' twice");
refused(null, { deploy: { method: "ci", workflows: ["deploy.yml", ""] } }, "'profile.deploy.workflows[1]' is required");
refused(null, { deploy: { method: "ci", workflows: ["   "] } }, "'profile.deploy.workflows[0]' is required");
refused(null, { deploy: { method: "ci", workflows: [null] } }, "'profile.deploy.workflows[0]' is required");
refused(null, { deploy: { method: "ci", workflows: ["--repo=attacker/x"] } }, "cannot start with '-'");
refused(null, { deploy: { method: "ci", workflows: [" -R x"] } }, "cannot start with '-'");
refused(null, { deploy: { method: "ci", workflows: [`${"a".repeat(197)}.yml`] } }, "at most 200 characters");
assert.equal(deployOf(null, { method: "ci", workflows: [`${"a".repeat(196)}.yml`] }).workflows[0].length, 200, "200 is allowed");
refused(null, { deploy: { method: "ci", workflows: ["deploy.yml\nrelease.yml"] } }, "without control characters");
refused(null, { deploy: { method: "ci", workflows: ["deploy\u0000.yml"] } }, "without control characters");
refused(null, { deploy: { method: "ci", workflows: ["deploy\u009b.yml"] } }, "without control characters");
refused(null, { deploy: { method: "ci", workflows: ["deploy.yml\t"] } }, "without control characters");
assert.deepEqual(deployOf(null, { method: "ci", workflows: ["  deploy \u00a0site.yml  "] }).workflows, ["deploy \u00a0site.yml"]);
refused(null, { deploy: { method: "ci", workflows: [7] } }, "must be a string");
refused(null, { deploy: { method: "ci", workflows: "deploy.yml" } }, "must be an array");
refused(null, { deploy: { method: "ci", workflow: "-x" } }, "'profile.deploy.workflow' cannot start with '-'");
refused(null, { deploy: { method: "ci", workflow: "a\rb.yml" } }, "'profile.deploy.workflow' must be a workflow file name");
refused(null, { deploy: { method: "ci", workflow: "\n" } }, "'profile.deploy.workflow' must be a workflow file name");
refused(null, { deploy: { method: "ci", workflow: "a".repeat(201) } }, "'profile.deploy.workflow' must be at most 200 characters");
refused(stored, { deploy: { method: "ci", workflow: "-x" } }, "cannot start with '-'");
console.log("Deploy workflows passed: the four merge rules, an older client keeping a list of two, and every refused entry.");

// --- the board's other repositories -------------------------------------------------------------
const cli = { name: "cli", repo_url: "https://github.com/example/cli.git" };
const site = { name: "site", repo_url: "https://github.com/example/site.git" };
const withDeploy = mergeProfile(null, {
  repos: [
    { ...cli, test_command: "go test ./...", deploy: { method: "ci", workflows: ["release.yml"] } },
    { ...site, deploy: { method: "command", command: "npm run deploy" } },
  ],
});
assert.deepEqual(withDeploy.repos[0].deploy, { method: "ci", workflows: ["release.yml"], command: "" });
assert.deepEqual(withDeploy.repos[1].deploy, { method: "command", workflows: [], command: "npm run deploy" });

// A save that does not name `deploy` — today's console, which sends name, URL, branch and test command — keeps it.
const resaved = mergeProfile(withDeploy, { repos: [{ ...cli, default_branch: "main", test_command: "go test ./..." }, site] });
assert.deepEqual(resaved.repos[0].deploy, withDeploy.repos[0].deploy);
assert.deepEqual(resaved.repos[1].deploy, withDeploy.repos[1].deploy);
// A save that names it replaces it whole; `null` clears it to none.
assert.deepEqual(mergeProfile(withDeploy, { repos: [{ ...cli, deploy: { method: "ci-dispatch", workflows: ["a.yml", "b.yml"] } }] }).repos[0].deploy, { method: "ci-dispatch", workflows: ["a.yml", "b.yml"], command: "" });
assert.deepEqual(mergeProfile(withDeploy, { repos: [{ ...cli, deploy: null }] }).repos[0].deploy, NONE);
// A renamed repository is a new one: it starts from none, as its test command and preparation do.
const renamed = mergeProfile(withDeploy, { repos: [{ ...cli, name: "tools" }] });
assert.deepEqual(renamed.repos[0].deploy, NONE);
assert.equal(renamed.repos[0].test_command, "");
// A repository added without it ships by none.
assert.deepEqual(mergeProfile(null, { repos: [cli] }).repos[0].deploy, NONE);
// Kept from what is stored: a repository from before deploy settings starts from none too.
assert.deepEqual(mergeProfile({ repos: [{ ...cli, test_command: "make", worktree: { prep: "", prep_inputs: [], cache: [], copy: [] } }] }, { repos: [cli] }).repos[0].deploy, NONE);

// A repository's deploy is refused by the same rules, and never by altengine: the board's targets are the main one's.
refused(null, { repos: [{ ...cli, deploy: { method: "altengine" } }] }, "'profile.repos[0].deploy.method' must be one of: none, ci, ci-dispatch, command");
refused(null, { repos: [{ ...cli, deploy: { method: "ftp" } }] }, "'profile.repos[0].deploy.method'");
refused(null, { repos: [{ ...cli, deploy: { method: "ci", workflows: six } }] }, "'profile.repos[0].deploy.workflows' may have at most 5 entries");
refused(null, { repos: [{ ...cli, deploy: { method: "ci", workflows: ["r.yml", "r.yml"] } }] }, "names 'r.yml' twice");
refused(null, { repos: [{ ...cli, deploy: { method: "ci", workflows: [""] } }] }, "'profile.repos[0].deploy.workflows[0]' is required");
refused(null, { repos: [{ ...cli, deploy: { method: "ci", workflows: ["-x"] } }] }, "cannot start with '-'");
refused(null, { repos: [{ ...cli, deploy: { method: "ci", workflows: ["a".repeat(201)] } }] }, "at most 200 characters");
refused(null, { repos: [{ ...cli, deploy: { method: "command", command: "x".repeat(501) } }] }, "'profile.repos[0].deploy.command' must be at most 500 characters");
refused(null, { repos: [{ ...cli, deploy: "ci" }] }, "'profile.repos[0].deploy' must be an object");
console.log("Repository deploy settings passed: validated when named, kept by name when not, none when renamed or new, and altengine refused.");

// --- read back as stored ------------------------------------------------------------------------
// A profile saved before the list: the daemon of any age reads `workflow`, so nothing adds a list on read
// or on a save that leaves `deploy` and `repos` out.
const legacy = { type: "webapp", deploy: { method: "ci", workflow: "deploy.yml", branch: "", command: "", altengine_instances: [], altengine_targets: [] }, repos: [{ ...cli, default_branch: "", test_command: "", worktree: { prep: "", prep_inputs: [], cache: [], copy: [] } }] };
const before = structuredClone(legacy);
assert.deepEqual(profileView({ key: "b", name: "B", profile: legacy }).profile, before, "read as stored");
assert.deepEqual(mergeProfile(legacy, { description: "Saved elsewhere" }), { ...before, description: "Saved elsewhere" }, "a save of another field leaves both alone");
assert.deepEqual(legacy, before, "and the stored object is not changed in place");
console.log("Stored profiles passed: one with only `workflow` comes back unchanged.");

// --- a setup duty -------------------------------------------------------------------------------
const { store, table } = testStore();
const setupAgent = { kind: "agent", projectId: "board", defaultAgentId: "setup" };
const ctx = { caller: setupAgent, defaultAgentId: "setup", store, cfg: {}, env: {}, publish: async () => {} };
await store.putOne("projects", "board", { owner_uid: "owner", name: "Board", profile: mergeProfile(null, { deploy: two, repos: [{ ...cli, test_command: "go test ./..." }, site] }) });
await store.putOne("duties", "setup-1", { project_id: "board", owner_uid: "owner", kind: "setup", status: "active", assigned_agent_id: "setup", title: "Setup", brief: "Set up", created_at: 1 });
const row = () => table("projects").get("board");

// It records how a repository the owner named ships, beside its test command, and leaves the others alone.
const proposed = await proposeProfile(ctx, { duty_id: "setup-1", repos: [{ name: "cli", deploy: { method: "ci", workflows: ["release.yml"] } }] });
assert.deepEqual(proposed.profile.repos.map((r) => r.name), ["cli", "site"], "it adds and removes none");
assert.deepEqual(row().profile.repos[0].deploy, { method: "ci", workflows: ["release.yml"], command: "" });
assert.equal(row().profile.repos[0].test_command, "go test ./...", "what it did not send is kept");
assert.deepEqual(row().profile.repos[1].deploy, NONE);
assert.deepEqual(row().profile.deploy.workflows, ["deploy-site.yml", "release.yml"], "the main repository's list is untouched");
// Its next proposal, naming only a test command, keeps that deploy.
await proposeProfile(ctx, { duty_id: "setup-1", repos: [{ name: "cli", test_command: "go test -race ./..." }] });
assert.deepEqual(row().profile.repos[0].deploy, { method: "ci", workflows: ["release.yml"], command: "" });
// An older setup prompt re-sending the main `workflow` it read keeps the list; a list sent replaces it.
await proposeProfile(ctx, { duty_id: "setup-1", deploy: { method: "ci", workflow: "deploy-site.yml" } });
assert.deepEqual(row().profile.deploy.workflows, ["deploy-site.yml", "release.yml"]);
await proposeProfile(ctx, { duty_id: "setup-1", deploy: { method: "ci", workflows: ["release.yml", "deploy-site.yml"] } });
assert.deepEqual([row().profile.deploy.workflow, ...row().profile.deploy.workflows], ["release.yml", "release.yml", "deploy-site.yml"]);
// A repository the board does not name, or a deploy that is not allowed, is refused and stores nothing.
const stamp = row().profile.updated_at;
await assert.rejects(() => proposeProfile(ctx, { duty_id: "setup-1", repos: [{ name: "nope", deploy: { method: "ci", workflows: ["x.yml"] } }] }), (err) => err.status === 400 && /no repository named 'nope'/.test(err.message));
await assert.rejects(() => proposeProfile(ctx, { duty_id: "setup-1", repos: [{ name: "site", deploy: { method: "altengine" } }] }), (err) => err.status === 400 && /deploy\.method/.test(err.message));
assert.equal(row().profile.updated_at, stamp, "nothing was stored");
console.log("Setup passed: it records `deploy` for a repository the owner named, refuses one it does not, and keeps the list.");

// --- through MCP, as an agent calls it ------------------------------------------------------------
const mcpAgent = { ...setupAgent, tokenKey: "setup-token", scope: "agent" };
const rpc = async (method, params = {}) =>
  (await handleMcp({ ...ctx, caller: { ...mcpAgent } }, new Request("http://local/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), 8192)).json();
const propose = (await rpc("tools/list")).result.tools.find((t) => t.name === "board_profile_propose").inputSchema.properties;
assert.equal(propose.deploy.properties.workflows.type, "array");
assert.match(propose.deploy.properties.workflow.description, /single-workflow form/);
assert.deepEqual(propose.repos.items.properties.deploy.properties.method.enum, ["none", "ci", "ci-dispatch", "command"]);
assert.equal(propose.repos.items.properties.deploy.properties.workflows.type, "array");
const viaMcp = await rpc("tools/call", { name: "board_profile_propose", arguments: { duty_id: "setup-1", deploy: { method: "ci", workflows: ["deploy-site.yml"] }, repos: [{ name: "site", deploy: { method: "ci-dispatch", workflows: ["pages.yml"] } }] } });
assert.notEqual(viaMcp.result.isError, true, JSON.stringify(viaMcp));
assert.deepEqual(row().profile.deploy.workflows, ["deploy-site.yml"]);
assert.deepEqual(row().profile.repos[1].deploy, { method: "ci-dispatch", workflows: ["pages.yml"], command: "" });
const refusedViaMcp = await rpc("tools/call", { name: "board_profile_propose", arguments: { duty_id: "setup-1", deploy: { method: "ci", workflows: ["-x"] } } });
assert.ok(refusedViaMcp.error || refusedViaMcp.result.isError, "MCP refuses what REST refuses");
assert.deepEqual(row().profile.deploy.workflows, ["deploy-site.yml"]);
console.log("MCP passed: `board_profile_propose` names `workflows`, keeps `workflow`, takes `deploy` for each repository, and refuses what REST refuses.");
