#!/usr/bin/env node
// Board settings saves that cannot undo each other.
//
// The function (functions/src/profile.js): every write of a profile stamps `profile.updated_at`, later
// than the stamp before; a write that sends `updated_at` is refused with a 409 when the profile has
// changed since, and stores nothing; one that sends none is unconditional, as it always was; and it is
// still the owner's alone. Then the console's side (app/src/lib/runners.js): MCP servers merged by name
// onto the board's list as it is now, a server changed on both sides refused, and the sentence saying
// what was changed elsewhere.
import assert from "node:assert/strict";
import { createProject } from "../functions/src/projects.js";
import { profileStamp, proposeProfile, updateProfile } from "../functions/src/profile.js";
import { changedElsewhere, mcpServersPayload, mergeMcpServers, mcpServerDraft, sameServer, stampOf } from "../app/src/lib/runners.js";
import { testStore } from "./test-store.mjs";

const { store, table } = testStore();
const owner = { kind: "human", uid: "owner", name: "Owner" };
const member = { kind: "human", uid: "member", name: "Member" };
const setupAgent = { kind: "agent", projectId: "board", defaultAgentId: "setup" };
const events = [];
const ctx = (caller) => ({ caller, defaultAgentId: caller.defaultAgentId, store, cfg: {}, env: {}, publish: async (...e) => events.push(e) });
await store.putOne("projects", "board", { owner_uid: "owner", name: "Board" });
await store.putOne("memberships", "board:member", { uid: "member", project_id: "board" });
const row = () => table("projects").get("board");
const refusal = async (body, caller = owner) => {
  try {
    await updateProfile(ctx(caller), { project_id: "board", ...body });
  } catch (err) {
    return err;
  }
  assert.fail(`expected a refusal for ${JSON.stringify(body)}`);
};

// A board with no profile is at 0, and a write based on that read goes through and stamps it.
assert.equal(profileStamp(row().profile), 0);
const first = await updateProfile(ctx(owner), { project_id: "board", profile: { secrets: [{ name: "OLD_TOKEN" }] }, updated_at: 0 });
assert.ok(first.profile.updated_at > 0, "the save is stamped");
assert.equal(stampOf(first), row().profile.updated_at, "the answer carries the stamp the board stored");
assert.deepEqual(Object.keys(first).sort(), ["name", "profile", "project_id", "roster", "rules_version", "runner"], "the answer keeps its shape");

// Tab A, which read `first`, adds DEPLOY_KEY; tab B, which also read `first`, then sends a list without it.
const tabA = await updateProfile(ctx(owner), { project_id: "board", profile: { secrets: [{ name: "OLD_TOKEN" }, { name: "DEPLOY_KEY" }] }, updated_at: stampOf(first) });
assert.ok(tabA.profile.updated_at > first.profile.updated_at, "every write moves the stamp on, even within one millisecond");
const published = events.length;
const stale = await refusal({ profile: { secrets: [] }, updated_at: stampOf(first) });
assert.equal(stale.status, 409, "a write based on an older read is a conflict");
assert.match(stale.message, /changed since you read them/);
assert.deepEqual(row().profile.secrets.map((s) => s.name), ["OLD_TOKEN", "DEPLOY_KEY"], "and stores nothing: DEPLOY_KEY is still named");
assert.equal(row().profile.updated_at, tabA.profile.updated_at);
assert.equal(events.length, published, "nothing is announced for a refused write");

// The same refusal for the MCP servers, the runner, and any other part: the stamp is the whole profile's.
for (const body of [
  { profile: { mcp_servers: [] } },
  { profile: { notes: { auto_suggest_hours: 6 } } },
  { runner: { parallel: 2 } },
  { profile: { description: "x" }, runner: { parallel: 2 } },
]) {
  assert.equal((await refusal({ ...body, updated_at: stampOf(first) })).status, 409, JSON.stringify(body));
}
assert.equal(row().runner, null, "a refused runner write stores nothing either");
// A stamp from the future is not the profile's either.
assert.equal((await refusal({ profile: { secrets: [] }, updated_at: tabA.profile.updated_at + 1 })).status, 409);
// Only a number is a stamp.
assert.equal((await refusal({ profile: { secrets: [] }, updated_at: "soon" })).status, 400);

// Read again, the change goes through, made to what is there now.
const tabB = await updateProfile(ctx(owner), { project_id: "board", profile: { secrets: [{ name: "DEPLOY_KEY" }] }, updated_at: stampOf(tabA) });
assert.deepEqual(tabB.profile.secrets.map((s) => s.name), ["DEPLOY_KEY"]);
assert.deepEqual(events.at(-1), ["board", null, { t: "board", what: "profile" }], "the event says only that the profile changed");

// Without `updated_at` a write is unconditional, as before: existing callers keep working.
const blind = await updateProfile(ctx(owner), { project_id: "board", profile: { description: "No stamp sent" } });
assert.equal(blind.profile.description, "No stamp sent");
assert.deepEqual(blind.profile.secrets.map((s) => s.name), ["DEPLOY_KEY"], "a partial write leaves the rest alone");
const runnerOnly = await updateProfile(ctx(owner), { project_id: "board", runner: { parallel: 3 }, updated_at: stampOf(blind) });
assert.equal(runnerOnly.runner.parallel, 3, "a matching stamp lets a runner write through");
assert.equal(runnerOnly.profile.updated_at, blind.profile.updated_at, "a runner write leaves the profile and its stamp alone");

// Still the owner's: a member is refused before the stamp is looked at, and so is an agent.
assert.equal((await refusal({ profile: { secrets: [] }, updated_at: stampOf(runnerOnly) }, member)).status, 403);
assert.equal((await refusal({ profile: { secrets: [] }, updated_at: stampOf(runnerOnly) }, setupAgent)).status, 403);
assert.deepEqual(row().profile.secrets.map((s) => s.name), ["DEPLOY_KEY"]);

// A setup duty's proposal changes the profile, so it moves the stamp: a page that read before it is behind.
await store.putOne("duties", "setup-1", { project_id: "board", owner_uid: "owner", kind: "setup", status: "active", assigned_agent_id: "setup", title: "Setup", brief: "Set up", created_at: 1 });
const beforeSetup = row().profile.updated_at;
await proposeProfile(ctx(setupAgent), { duty_id: "setup-1", test_command: "npm test" });
assert.ok(row().profile.updated_at > beforeSetup, "a proposal stamps the profile");
assert.equal((await refusal({ profile: { secrets: [] }, updated_at: beforeSetup })).status, 409);

// A board made with a profile starts stamped; one made without has none until its first save.
await createProject(ctx(owner), { project_id: "made", name: "Made", profile: { type: "game" } });
assert.ok(table("projects").get("made").profile.updated_at > 0, "a board made with a profile starts stamped");
await createProject(ctx(owner), { project_id: "bare", name: "Bare" });
assert.equal(table("projects").get("bare").profile, undefined);
console.log("Stale profile writes passed: every write stamps the profile, a stale `updated_at` is a 409 that stores and announces nothing, none sent is unconditional, owner only, and setup and creation stamp it too.");

// --- the console: MCP servers merged onto the board's list as it is now ------------------------------
const shop = { name: "shop", url: "https://mcp.example.com/mcp", env: {}, secrets: ["Authorization"], tools: [], note: "The shop" };
const gh = { name: "gh", command: "npx", args: ["gh-mcp"], env: { A: "1", B: "2" }, secrets: ["GITHUB_TOKEN"], tools: [], note: "" };
const docs = { name: "docs", url: "https://docs.example.com/mcp", env: {}, secrets: [], tools: [], note: "Docs" };
const asForm = (list) => list.map((s) => mcpServerDraft(s));

// The datastore keeps no key order; a server read back is the same server.
assert.ok(sameServer(gh, { ...gh, env: { B: "2", A: "1" } }));
assert.ok(sameServer(shop, mcpServersPayload(asForm([shop]))[0]), "the form's payload of an untouched server is that server");
assert.ok(!sameServer(gh, { ...gh, note: "changed" }));

// Untouched, nothing is changed, and a server added elsewhere stays.
let out = mergeMcpServers([shop, gh], mcpServersPayload(asForm([shop, gh])), [shop, gh, docs]);
assert.deepEqual(out, { servers: [shop, gh, docs], conflicts: [] });

// This page removes gh while someone else added docs: docs stays, gh goes.
out = mergeMcpServers([shop, gh], mcpServersPayload(asForm([shop])), [shop, gh, docs]);
assert.deepEqual(out.servers.map((s) => s.name), ["shop", "docs"]);
assert.deepEqual(out.conflicts, []);

// This page changes shop's note and adds one; someone else changed gh: theirs is kept, ours applied.
const shopNote = { ...mcpServersPayload(asForm([shop]))[0], note: "The shop's API" };
const ghElsewhere = { ...gh, tools: ["issues"] };
const added = mcpServersPayload(asForm([{ name: "tracker", command: "npx", args: ["tracker-mcp"], env: {}, secrets: [], tools: [], note: "" }]))[0];
out = mergeMcpServers([shop, gh], [shopNote, mcpServersPayload(asForm([gh]))[0], added], [shop, ghElsewhere]);
assert.deepEqual(out.servers.map((s) => s.name), ["shop", "gh", "tracker"]);
assert.equal(out.servers[0].note, "The shop's API");
assert.deepEqual(out.servers[1].tools, ["issues"], "a server changed only elsewhere keeps that change");
assert.deepEqual(out.conflicts, []);

// The same server changed on both sides, or removed elsewhere while changed here, is a conflict.
assert.deepEqual(mergeMcpServers([shop, gh], [shopNote, gh], [{ ...shop, tools: ["orders"] }, gh]).conflicts, ["shop"]);
assert.deepEqual(mergeMcpServers([shop, gh], [shopNote, gh], [gh]).conflicts, ["shop"]);
// A name added on both sides is a conflict unless both added the same server.
assert.deepEqual(mergeMcpServers([shop], [shop, added], [shop, { ...added, note: "theirs" }]).conflicts, ["tracker"]);
assert.deepEqual(mergeMcpServers([shop], [shop, added], [shop, added]), { servers: [shop, added], conflicts: [] });
// Removed on both sides is no conflict, and nothing to do.
assert.deepEqual(mergeMcpServers([shop, gh], [shop], [shop]), { servers: [shop], conflicts: [] });

// What was changed elsewhere, said once.
const same = (a, b) => a.note === b.note;
assert.equal(changedElsewhere([{ name: "OLD_TOKEN", note: "" }], [{ name: "OLD_TOKEN", note: "" }], same), "");
assert.equal(
  changedElsewhere([{ name: "OLD_TOKEN", note: "" }], [{ name: "OLD_TOKEN", note: "" }, { name: "DEPLOY_KEY", note: "" }], same),
  "This page was out of date: DEPLOY_KEY was added elsewhere, and the list shows that now.",
);
assert.equal(
  changedElsewhere([{ name: "A", note: "" }, { name: "B", note: "" }, { name: "C", note: "" }], [{ name: "C", note: "new" }, { name: "D", note: "" }, { name: "E", note: "" }], same),
  "This page was out of date: D and E were added, A and B were removed, C was changed elsewhere, and the list shows that now.",
);
console.log("Console merge passed: MCP servers merged by name onto the board's list, both-sides changes refused, and changes made elsewhere said.");
