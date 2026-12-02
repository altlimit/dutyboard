#!/usr/bin/env node
// Board settings saves that cannot undo each other.
//
// The function (functions/src/profile.js): every write of a profile stamps `profile.updated_at`, later
// than the stamp before; a write that sends `updated_at` is refused with a 409 when the profile has
// changed since, and stores nothing; one that sends none is unconditional, as it always was; and it is
// still the owner's alone. Writes that overlap (functions/src/board-write.js): of two sent with one
// stamp, exactly one is stored and the other is refused; partial writes, and every other write of the
// board row, keep each other's changes; stamps only move forward; a lock left by a write that was undone
// does not lock the board; old locks are deleted; a row nobody can win is a 409. Then the console's side
// (app/src/lib/runners.js): MCP servers merged by name onto the board's list as it is now, a server
// changed on both sides refused, two servers of one name refused, and the sentence saying what was
// changed elsewhere.
import assert from "node:assert/strict";
import { createProject, renameProject } from "../functions/src/projects.js";
import { acceptRules, profileStamp, proposeProfile, submitRules, updateProfile } from "../functions/src/profile.js";
import { BOARD_LOCKS } from "../functions/src/board-write.js";
import { changedElsewhere, duplicateNames, mcpServersPayload, mergeMcpServers, mcpServerDraft, sameServer, stampOf } from "../app/src/lib/runners.js";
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

// --- writes that overlap -------------------------------------------------------------------------
// Started together, each reads the row before either writes: the store commits one transaction after the
// other, as the datastore does, so whichever commits second meets the first one's lock.
const names = () => row().profile.secrets.map((s) => s.name);
const settled = async (...writes) => {
  const out = await Promise.allSettled(writes.map((w) => w()));
  return { stored: out.filter((r) => r.status === "fulfilled").map((r) => r.value), refused: out.filter((r) => r.status === "rejected").map((r) => r.reason) };
};
const put = (body) => () => updateProfile(ctx(owner), { project_id: "board", ...body });

// Two tabs that read one stamp: one adds DEPLOY_KEY, the other empties the list. One is stored, the other
// refused, whichever lands first — never both, so a name one of them stored is never dropped unseen.
for (const order of [["add first", false], ["empty first", true]]) {
  await updateProfile(ctx(owner), { project_id: "board", profile: { secrets: [{ name: "OLD_TOKEN" }] } });
  const seen = row().profile.updated_at;
  const add = put({ profile: { secrets: [{ name: "OLD_TOKEN" }, { name: "DEPLOY_KEY" }] }, updated_at: seen });
  const empty = put({ profile: { secrets: [] }, updated_at: seen });
  const { stored, refused } = await settled(...(order[1] ? [empty, add] : [add, empty]));
  assert.equal(stored.length, 1, `${order[0]}: exactly one of two writes from one read is stored`);
  assert.deepEqual(refused.map((e) => e.status), [409], `${order[0]}: the other is refused`);
  assert.deepEqual(names(), stored[0].profile.secrets.map((s) => s.name), `${order[0]}: the board has what the stored one sent`);
  assert.equal(row().profile.updated_at, stored[0].profile.updated_at);
}

// Partial writes with no stamp, at once: each is merged onto the other's, so both changes stay.
await updateProfile(ctx(owner), { project_id: "board", profile: { secrets: [{ name: "OLD_TOKEN" }] } });
let both = await settled(put({ profile: { secrets: [{ name: "OLD_TOKEN" }, { name: "NPM_TOKEN" }] } }), put({ profile: { notes: { auto_suggest_hours: 6 } } }), put({ runner: { parallel: 4 } }));
assert.equal(both.stored.length, 3, "partial writes are all stored");
assert.deepEqual(names(), ["OLD_TOKEN", "NPM_TOKEN"]);
assert.equal(row().profile.notes.auto_suggest_hours, 6);
assert.equal(row().runner.parallel, 4);
const stamps = both.stored.map((v) => v.profile.updated_at).filter((t, i, all) => all.indexOf(t) === i);
assert.ok(stamps.length >= 2, "each profile write has a stamp of its own");
assert.equal(row().profile.updated_at, Math.max(...both.stored.map((v) => v.profile.updated_at)), "the stored stamp is the latest: it never moves back");

// Every other write of the board row — a rename, the rules accepted, a setup proposal — at the same
// moment as a secrets save: neither puts back what the other changed.
await store.putOne("duties", "rules-1", { project_id: "board", owner_uid: "owner", kind: "rules", status: "active", assigned_agent_id: "setup", title: "Rules", brief: "Write", created_at: 1 });
await submitRules(ctx(setupAgent), { duty_id: "rules-1", body: "Be careful." });
const beforeAll = row().profile.updated_at;
both = await settled(
  put({ profile: { secrets: [{ name: "OLD_TOKEN" }, { name: "NPM_TOKEN" }, { name: "SENTRY_TOKEN" }] }, updated_at: beforeAll }),
  () => renameProject(ctx(owner), { project_id: "board", name: "Renamed" }),
  () => acceptRules(ctx(owner), { project_id: "board" }),
  () => proposeProfile(ctx(setupAgent), { duty_id: "setup-1", test_command: "npm run verify" }),
);
assert.equal(row().name, "Renamed");
assert.equal(row().rules_version, 1);
assert.equal(row().profile.test_command, "npm run verify");
assert.equal(both.refused.length + both.stored.length, 4);
if (both.refused.length) {
  // The proposal moved the stamp before the save committed: refused, not merged over.
  assert.deepEqual(both.refused.map((e) => e.status), [409]);
  assert.deepEqual(names(), ["OLD_TOKEN", "NPM_TOKEN"]);
} else assert.deepEqual(names(), ["OLD_TOKEN", "NPM_TOKEN", "SENTRY_TOKEN"]);

// A lock whose write was undone by one that did not come through writeBoard (a function deployed before
// it, still answering during an upgrade) does not lock the board: it is cleared and the write goes on.
const undone = structuredClone(row());
await updateProfile(ctx(owner), { project_id: "board", profile: { description: "Then undone" } });
await store.putOne("projects", "board", undone);
const afterUndo = await updateProfile(ctx(owner), { project_id: "board", profile: { description: "Written again" }, updated_at: undone.profile.updated_at });
assert.equal(afterUndo.profile.description, "Written again");
assert.equal(row().rev, undone.rev + 1);

// Locks are kept long enough to refuse a slow write, then deleted with a later write.
const kept = table(BOARD_LOCKS).size;
assert.ok(kept >= 1 && row().rev_locks.length === kept, "each write's lock is listed on the row");
await store.putOne("projects", "board", { ...row(), rev_locks: row().rev_locks.map(([k, at]) => [k, at - 11 * 60_000]) });
await updateProfile(ctx(owner), { project_id: "board", profile: { description: "Ten minutes on" } });
assert.equal(table(BOARD_LOCKS).size, 1, "locks older than ten minutes are deleted with the next write");
assert.equal(row().rev_locks.length, 1);

// A row that another write always reaches first is not retried for ever: the caller is told to retry.
const busy = testStore();
const busyCtx = { ...ctx(owner), store: busy.store };
await busy.store.putOne("projects", "busy", { owner_uid: "owner", name: "Busy" });
const commit = busy.store.transaction;
busy.store.transaction = async (ops) => {
  const lock = ops.find((op) => op.collection === BOARD_LOCKS && op.op === "put");
  const now = busy.table("projects").get("busy");
  // Another write lands first, every time: the row moves on and takes the lock this one wanted.
  await commit([{ op: "put", collection: BOARD_LOCKS, key: `${lock.key}-other`, data: { ...lock.data } }, { op: "put", collection: "projects", key: "busy", data: { ...now, rev: (now.rev || 0) + 1 } }]);
  return commit(ops);
};
await busy.store.ensureUniqueIndex(BOARD_LOCKS, ["replaces"]);
await assert.rejects(() => updateProfile(busyCtx, { project_id: "busy", profile: { description: "Never" } }), (err) => err.status === 409 && /several requests at once/.test(err.message));
assert.equal(busy.table("projects").get("busy").profile, undefined, "and stores nothing");
console.log("Overlapping writes passed: one of two writes from one read stored and the other refused either way round, partial and other board writes all kept, stamps only forward, an undone write's lock cleared, old locks deleted, and a row nobody wins refused with a 409.");

// --- the console: MCP servers merged onto the board's list as it is now ------------------------------
const shop = { name: "shop", url: "https://mcp.example.com/mcp", env: {}, secrets: ["Authorization"], tools: [], note: "The shop" };
const gh = { name: "gh", command: "npx", args: ["gh-mcp"], env: { A: "1", B: "2" }, secrets: ["GITHUB_TOKEN"], tools: [], note: "" };
const docs = { name: "docs", url: "https://docs.example.com/mcp", env: {}, secrets: [], tools: [], note: "Docs" };
const asForm = (list) => list.map((s) => mcpServerDraft(s));

// Two servers of one name are said once each, and refused before any merge: by name, one would replace the other.
assert.deepEqual(duplicateNames([{ name: "shop" }, { name: "gh" }, { name: "shop" }, { name: "gh" }, { name: "shop" }]), ["shop", "gh"]);
assert.deepEqual(duplicateNames([{ name: "shop" }, { name: "gh" }]), []);
assert.throws(() => mergeMcpServers([shop], [shop, { ...gh, name: "shop" }], [shop]), /two MCP servers are named 'shop'/);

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
