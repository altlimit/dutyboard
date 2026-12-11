#!/usr/bin/env node
// Chats (docs/design/chats.md): who may chat on which machine, a turn from send to reply, and what a
// chat's tools reach — offline, against the in-memory store.
import assert from "node:assert/strict";
import { chatAgents, sendChat, stopChat, renameChat, deleteChat, claimChat, chatActivity, replyChat, chatCaller, queuedChats, TURN_MS } from "../functions/src/chats.js";
import { handleMcp } from "../functions/src/mcp.js";
import { testStore } from "./test-store.mjs";

const { store, table } = testStore();
const published = [];
const env = { channel: { publish: async (_t, channel, payload) => published.push({ channel, payload }) } };
const cfg = { channelInstance: "live" };
const ctx = (caller) => ({ caller, store, cfg, env, defaultAgentId: "", publish: async () => {} });

const owner = { kind: "human", uid: "owner", name: "Owner" };
const member = { kind: "human", uid: "member", name: "Member" };
const stranger = { kind: "human", uid: "stranger", name: "Stranger" };

// Owner has boards `alpha` and `beta`; member is on `alpha` only. Owner's machine `studio` works both.
// Member's own machine `laptop` works nothing.
await store.putOne("projects", "alpha", { owner_uid: "owner", name: "Alpha" });
await store.putOne("projects", "beta", { owner_uid: "owner", name: "Beta" });
await store.putOne("projects", "gamma", { owner_uid: "stranger", name: "Gamma" });
await store.putOne("memberships", "alpha:member", { uid: "member", project_id: "alpha" });
const options = [{ agent: "claude-code", model: "opus", effort: "" }, { agent: "cursor", model: "", effort: "" }];
await store.putOne("machines", "k-studio", { machine_id: "studio", owner_uid: "owner", owner_name: "Owner", name: "studio", agent_prefix: "m-studio", agent_options: options });
await store.putOne("machines", "k-laptop", { machine_id: "laptop", owner_uid: "member", owner_name: "Member", name: "laptop", agent_prefix: "m-laptop", agent_options: options });
await store.putOne("machines", "k-old", { machine_id: "old", owner_uid: "owner", owner_name: "Owner", name: "old", agent_prefix: "m-old", agent_options: options });
for (const b of ["alpha", "beta"]) await store.putOne("machine_links", `${b}:studio`, { project_id: b, machine_id: "studio", owner_uid: "owner" });
await store.putOne("machine_links", "gamma:old", { project_id: "gamma", machine_id: "old", owner_uid: "owner" });
const ready = { items: [{ key: "chats", state: "ok" }, { key: "claude-code", state: "ok" }] };
await store.putOne("machine_readiness", "studio", ready);
await store.putOne("machine_readiness", "laptop", ready);

const machine = (id) => ({ kind: "machine", machineId: id, ownerUid: id === "laptop" ? "member" : "owner", machineRow: [...table("machines").values()].find((m) => m.machine_id === id) });

// --- who may chat on what -------------------------------------------------------------------
{
  const { machines } = await chatAgents(ctx(member));
  const studio = machines.find((m) => m.machine_id === "studio");
  assert.deepEqual(studio.boards.map((b) => b.project_id), ["alpha"], "on someone else's machine: only the boards both share");
  assert.deepEqual(studio.options.map((o) => o.agent), ["claude-code"], "an agent nothing confines is the machine owner's alone without the sandbox");
  const laptop = machines.find((m) => m.machine_id === "laptop");
  assert.ok(laptop.mine && laptop.boards.some((b) => b.project_id === "alpha"), "your own machine reaches all your boards");
  assert.ok(!machines.some((m) => m.machine_id === "old"), "a machine on none of your boards is not offered");
  const ownView = (await chatAgents(ctx(owner))).machines.find((m) => m.machine_id === "studio");
  assert.deepEqual(ownView.options.map((o) => o.agent), ["claude-code", "cursor"]);
  assert.deepEqual(ownView.boards.map((b) => b.project_id).sort(), ["alpha", "beta"]);
  const old = (await chatAgents(ctx(owner))).machines.find((m) => m.machine_id === "old");
  assert.equal(old.chats, false, "a machine that has not said it chats is marked so");

  await store.putOne("machine_readiness", "studio", { items: [...ready.items, { key: "sandbox", state: "ok" }] });
  const sandboxed = (await chatAgents(ctx(member))).machines.find((m) => m.machine_id === "studio");
  assert.deepEqual(sandboxed.options.map((o) => o.agent), ["claude-code", "cursor"], "the sandbox confines every agent");
  await store.putOne("machine_readiness", "studio", ready);

  await assert.rejects(() => sendChat(ctx(stranger), { machine_id: "studio", option: options[0], text: "hi" }), /not found/, "a stranger cannot use the machine");
  await assert.rejects(() => sendChat(ctx(member), { machine_id: "studio", option: options[1], text: "hi" }), /does not offer/);
  await assert.rejects(() => sendChat(ctx(owner), { machine_id: "old", option: options[0], text: "hi" }), /cannot chat yet/);
  await assert.rejects(() => sendChat(ctx(member), { machine_id: "studio", option: { agent: "codex" }, text: "hi" }), /does not offer/);
}

// --- a turn ---------------------------------------------------------------------------------
const sent = await sendChat(ctx(member), { machine_id: "studio", option: options[0], text: "What is on Alpha?" });
const id = sent.chat.chat_id;
assert.equal(sent.chat.status, "queued");
assert.equal(sent.chat.mine, false);
assert.ok(published.some((p) => p.channel === "machine.studio" && p.payload.t === "chat" && p.payload.chat_id === id), "the machine is woken");
assert.ok(published.some((p) => p.channel === "user.member" && p.payload.chat_id === id), "the person's tabs hear it");
assert.deepEqual(await queuedChats(ctx(machine("studio")), "studio"), [id], "a poll finds it");
await assert.rejects(() => sendChat(ctx(member), { chat_id: id, text: "and?" }), /still answering/, "one turn at a time");
await assert.rejects(() => sendChat(ctx(stranger), { chat_id: id, text: "mine now" }), /not found/);
await assert.rejects(() => stopChat(ctx(owner), { chat_id: id }), /not found/, "a chat is its person's alone, not the machine owner's");
await assert.rejects(() => claimChat(ctx(machine("laptop")), { chat_id: id }), /not found/, "another machine cannot take it");

const claim = await claimChat(ctx(machine("studio")), { chat_id: id });
assert.equal(claim.session, "");
assert.equal(claim.own, false);
assert.deepEqual(claim.pending.map((m) => m.text), ["What is on Alpha?"]);
assert.deepEqual(claim.boards.map((b) => b.project_id), ["alpha"]);
await assert.rejects(() => claimChat(ctx(machine("studio")), { chat_id: id }), /no turn waiting/, "claimed once");

// --- the chat's tools -----------------------------------------------------------------------
const mcp = async (chatId, caller, method, params) => {
  const c = ctx(caller);
  c.caller = await chatCaller(c, chatId);
  const res = await handleMcp(c, new Request("http://x/chat/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
  return (await res.json()).result;
};
await assert.rejects(() => chatCaller(ctx(machine("laptop")), id), /not found/, "only the machine running it");
await assert.rejects(() => chatCaller(ctx({ ...machine("studio"), kind: "agent", projectId: "alpha" }), id), /without naming a board/);
const tools = (await mcp(id, machine("studio"), "tools/list")).tools.map((t) => t.name);
for (const t of ["chat_boards", "duty_list", "duty_enqueue", "note_add", "duty_get"]) assert.ok(tools.includes(t), t);
for (const t of ["duty_cancel", "duty_complete", "board_memory_write", "duty_claim", "duty_schedule_delete", "board_call"]) assert.ok(!tools.includes(t), `${t} is not a chat's`);
const enqueue = (await mcp(id, machine("studio"), "tools/list")).tools.find((t) => t.name === "duty_enqueue");
assert.ok(enqueue.inputSchema.required.includes("project_id"));
assert.ok(!("agent_id" in enqueue.inputSchema.properties) && !("spawned_by" in enqueue.inputSchema.properties));

const boards = await mcp(id, machine("studio"), "tools/call", { name: "chat_boards", arguments: {} });
assert.deepEqual(boards.structuredContent.boards.map((b) => b.project_id), ["alpha"]);
const filed = await mcp(id, machine("studio"), "tools/call", { name: "duty_enqueue", arguments: { project_id: "alpha", title: "Add export", brief: "Add CSV export; verify quoting.", agent_id: "m-studio/1", spawned_by: "x" } });
assert.ok(!filed.isError, JSON.stringify(filed));
const duty = table("duties").get(filed.structuredContent.duty_id);
assert.equal(duty.created_by, "member", "filed as the person");
assert.equal(duty.created_by_name, "Member via chat");
assert.equal(duty.spawned_by ?? null, null, "a field the chat's schema hides never reaches the handler");
const outside = await mcp(id, machine("studio"), "tools/call", { name: "duty_enqueue", arguments: { project_id: "beta", title: "No", brief: "No" } });
assert.ok(outside.isError && /does not reach/.test(outside.content[0].text), "the owner's other board is out of this chat's reach");
const theirs = await mcp(id, machine("studio"), "tools/call", { name: "duty_list", arguments: { project_id: "gamma" } });
assert.ok(theirs.isError);
await store.putOne("duties", "beta-duty", { project_id: "beta", owner_uid: "owner", status: "queued", title: "Hidden", brief: "x", kind: "work" });
const hidden = await mcp(id, machine("studio"), "tools/call", { name: "duty_get", arguments: { duty_id: "beta-duty" } });
assert.ok(hidden.isError && /not found/.test(hidden.content[0].text), "a duty on a board out of reach reads as missing");
const cancel = await mcp(id, machine("studio"), "tools/call", { name: "duty_cancel", arguments: { duty_id: duty.key } });
assert.ok(!cancel, "duty_cancel is no chat tool") ;

// --- the end of a turn ----------------------------------------------------------------------
assert.equal((await chatActivity(ctx(machine("studio")), { chat_id: id, turn_id: claim.turn_id, line: "Reading duties" })).ok, true);
assert.ok(published.some((p) => p.channel === "user.member" && p.payload.t === "chat_activity"));
await assert.rejects(() => replyChat(ctx(machine("studio")), { chat_id: id, turn_id: "turn_other", text: "late" }), /no longer/);
await replyChat(ctx(machine("studio")), { chat_id: id, turn_id: claim.turn_id, text: "Alpha has one duty.", session: "sess-1" });
await assert.rejects(() => chatCaller(ctx(machine("studio")), id), /not running/, "the tools close with the turn");
let row = table("chats").get(id);
assert.equal(row.status, "idle");
assert.equal(row.session, "sess-1");
assert.equal(row.count, 2);

// The next turn resumes the conversation, with only what is new.
await sendChat(ctx(member), { chat_id: id, text: "Thanks — and Beta?" });
const second = await claimChat(ctx(machine("studio")), { chat_id: id });
assert.equal(second.session, "sess-1");
assert.deepEqual(second.pending.map((m) => m.text), ["Thanks — and Beta?"]);
assert.equal(second.recent.length, 3);

// Stopping a running turn waits for the machine; a lapsed one frees the chat by itself.
const stopped = await stopChat(ctx(member), { chat_id: id });
assert.equal(stopped.chat.status, "running");
assert.ok(published.some((p) => p.channel === "machine.studio" && p.payload.t === "chat_stop"));
assert.equal((await chatActivity(ctx(machine("studio")), { chat_id: id, turn_id: second.turn_id, line: "x" })).stopping, true);
await replyChat(ctx(machine("studio")), { chat_id: id, turn_id: second.turn_id, text: "Stopped.", failed: true });
assert.equal(table("chats").get(id).last.role, "error");
await sendChat(ctx(member), { chat_id: id, text: "again" });
row = table("chats").get(id);
await store.putOne("chats", id, { ...row, turn_at: Date.now() - TURN_MS - 1 });
assert.deepEqual(await queuedChats(ctx(machine("studio")), "studio"), [], "a lapsed turn is not worked");
await sendChat(ctx(member), { chat_id: id, text: "once more" });

// Losing the board takes the machine away from the chat.
await store.delete("memberships", ["alpha:member"]);
await assert.rejects(() => claimChat(ctx(machine("studio")), { chat_id: id }), /no longer shares/);
await assert.rejects(() => sendChat(ctx(member), { chat_id: id, text: "hello?" }), /no longer share/);
await store.putOne("memberships", "alpha:member", { uid: "member", project_id: "alpha" });

// --- rename and delete ----------------------------------------------------------------------
assert.equal((await renameChat(ctx(member), { chat_id: id, title: "Alpha questions" })).chat.title, "Alpha questions");
await assert.rejects(() => deleteChat(ctx(owner), { chat_id: id }), /not found/);
await deleteChat(ctx(member), { chat_id: id });
assert.equal(table("chats").has(id), false);
assert.equal([...table("chat_messages").values()].filter((m) => m.chat_id === id).length, 0, "its messages go with it");

console.log("chats-check: ok");
