#!/usr/bin/env node
// Chats (docs/design/chats.md): who may chat on which machine, a turn from send to reply, and what a
// chat's tools reach — offline, against the in-memory store.
import assert from "node:assert/strict";
import { chatAgents, sendChat, stopChat, approveCard, renameChat, deleteChat, claimChat, chatActivity, steerChat, replyChat, chatCaller, queuedChats, TURN_MS } from "../functions/src/chats.js";
import { handleMcp } from "../functions/src/mcp.js";
import { attachChatFile, chatFileUrl, removeChatFile, attachFileToDuty, sweepStagedChatFiles, switchChat, knownChats, shareChatFile } from "../functions/src/chats.js";
import { deleteAttachment, sweepAttachmentPage, sweepReleasedBlobs } from "../functions/src/attachments.js";
import { testStore } from "./test-store.mjs";

const { store, table } = testStore();
const published = [];
// Storage: an object exists once "uploaded" (put in `blobs`).
const blobs = new Set();
let blobSeq = 0;
const blob = {
  uploadUrl: async () => ({ id: `blob-${++blobSeq}`, upload_url: "https://store/put", required_headers: {} }),
  get: async (_t, id) => (blobs.has(id) ? { download_url: `https://store/${id}` } : null),
  delete: async (_t, ids) => ids.forEach((id) => blobs.delete(id)),
};
const env = { channel: { publish: async (_t, channel, payload) => published.push({ channel, payload }) }, blob };
const cfg = { channelInstance: "live", blobInstance: "files" };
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

// A duty the chat files is a card in it, and links back to it.
assert.equal(duty.chat_id, id);
const dutyCard = [...table("chat_messages").values()].find((m) => m.chat_id === id && m.role === "card");
assert.equal(dutyCard.card.kind, "duty");
assert.equal(dutyCard.card.duty_id, duty.key);

// --- proposals: the chat proposes, the person decides ---------------------------------------
const propose = (args) => mcp(id, machine("studio"), "tools/call", { name: "chat_propose", arguments: args });
const p1 = await propose({ project_id: "alpha", action: "duty_cancel", args: { duty_id: duty.key, reason: "Not needed", agent_id: "m-studio/1" }, summary: "Cancel 'Add export'" });
assert.ok(!p1.isError, JSON.stringify(p1));
const cancelCard = p1.structuredContent.card_id;
assert.deepEqual(table("chat_messages").get(cancelCard).card.args, { duty_id: duty.key, reason: "Not needed" }, "only the action's own fields are kept");
assert.equal(table("chat_messages").get(cancelCard).card.state, "pending");
assert.equal(table("duties").get(duty.key).status, "queued", "a proposal runs nothing");
const offBoard = await propose({ project_id: "beta", action: "schedule_delete", args: { schedule_id: "s" }, summary: "x" });
assert.ok(offBoard.isError && /does not reach/.test(offBoard.content[0].text), "a board out of reach takes no proposal");
const wrongBoard = await propose({ project_id: "alpha", action: "duty_delete", args: { duty_id: "beta-duty" }, summary: "x" });
assert.ok(wrongBoard.isError && /not found/.test(wrongBoard.content[0].text), "nor a duty on one");
const unknown = await propose({ project_id: "alpha", action: "board_delete", args: {}, summary: "x" });
assert.ok(unknown.isError);
const memoryCard = (await propose({ project_id: "alpha", action: "memory_write", args: { body: "Notes", based_on: 0 }, summary: "Rewrite the memory" })).structuredContent.card_id;
const retitleCard = (await propose({ project_id: "alpha", action: "duty_update", args: { duty_id: duty.key, title: "Add CSV export", status: "done" }, summary: "Retitle it" })).structuredContent.card_id;
assert.deepEqual(table("chats").get(id).open_cards, [cancelCard, memoryCard, retitleCard]);

// --- the end of a turn ----------------------------------------------------------------------
assert.equal((await chatActivity(ctx(machine("studio")), { chat_id: id, turn_id: claim.turn_id, line: "Reading duties" })).ok, true);
assert.ok(published.some((p) => p.channel === "user.member" && p.payload.t === "chat_activity"));
await assert.rejects(() => replyChat(ctx(machine("studio")), { chat_id: id, turn_id: "turn_other", text: "late" }), /no longer/);
await replyChat(ctx(machine("studio")), { chat_id: id, turn_id: claim.turn_id, text: "Alpha has one duty.", session: "sess-1" });
await assert.rejects(() => chatCaller(ctx(machine("studio")), id), /not running/, "the tools close with the turn");
let row = table("chats").get(id);
assert.equal(row.status, "idle");
assert.equal(row.session, "sess-1");
assert.equal(row.count, 6, "the question, a duty card, three proposals, the answer");

// The person decides, as themselves, on the card's board.
const decide = (who, card, approve) => approveCard(ctx(who), { chat_id: id, card_id: card, approve });
await assert.rejects(() => decide(owner, retitleCard, true), /not found/, "the machine's owner decides nothing in your chat");
await assert.rejects(() => decide(member, dutyCard.key, true), /not found/, "a duty card is no proposal");
assert.equal((await decide(member, retitleCard, true)).card.state, "approved");
assert.equal(table("duties").get(duty.key).title, "Add CSV export");
assert.equal(table("duties").get(duty.key).status, "queued", "a field the action does not name is dropped");
await assert.rejects(() => decide(member, retitleCard, true), /already decided/, "a card acts once");
const memory = await decide(member, memoryCard, true);
assert.equal(memory.card.state, "failed", "with the person's own rights: a member does not write the memory");
assert.equal(table("chat_messages").get(memoryCard).card.state, "failed");
assert.equal((await decide(member, cancelCard, false)).card.state, "declined");
assert.equal(table("duties").get(duty.key).status, "queued");
assert.deepEqual(table("chats").get(id).open_cards, []);

// The next turn resumes the conversation, with only what is new — and what was decided.
await sendChat(ctx(member), { chat_id: id, text: "Thanks — and Beta?" });
const second = await claimChat(ctx(machine("studio")), { chat_id: id });
assert.equal(second.session, "sess-1");
assert.deepEqual(second.pending.map((m) => m.text), ["Thanks — and Beta?"]);
assert.equal(second.recent.length, 7);
assert.deepEqual(second.decisions.map((d) => [d.action, d.state]), [["duty_update", "approved"], ["memory_write", "failed"], ["duty_cancel", "declined"]]);
assert.deepEqual(table("chats").get(id).decisions, [], "told once");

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
await assert.rejects(() => claimChat(ctx(machine("studio")), { chat_id: id }), /no longer share/);
assert.equal(table("chats").get(id).last.role, "error", "the chat says why");
await assert.rejects(() => sendChat(ctx(member), { chat_id: id, text: "hello?" }), /no longer share/);
await store.putOne("memberships", "alpha:member", { uid: "member", project_id: "alpha" });

// --- a machine's owner turns off chats from other people --------------------------------------
{
  const queued = await sendChat(ctx(member), { machine_id: "studio", option: options[0], text: "Before the switch" });
  const studioKey = [...table("machines").entries()].find(([, m]) => m.machine_id === "studio")[0];
  await store.putOne("machines", studioKey, { ...table("machines").get(studioKey), chats_shared: false });
  assert.ok(!(await chatAgents(ctx(member))).machines.some((m) => m.machine_id === "studio"), "not offered to others");
  await assert.rejects(() => sendChat(ctx(member), { machine_id: "studio", option: options[0], text: "hi" }), /turned off chats/);
  await assert.rejects(() => claimChat(ctx(machine("studio")), { chat_id: queued.chat.chat_id }), /turned off chats/, "a turn queued before is refused");
  const said = table("chats").get(queued.chat.chat_id);
  assert.equal(said.status, "idle");
  assert.match(said.last.text, /turned off chats from other people/, "and the chat says why");
  assert.ok((await chatAgents(ctx(owner))).machines.some((m) => m.machine_id === "studio"), "its owner still chats on it");
  await store.putOne("machines", studioKey, { ...table("machines").get(studioKey), chats_shared: true });
  await deleteChat(ctx(member), { chat_id: queued.chat.chat_id });
}

// --- a chat about one board -----------------------------------------------------------------
await assert.rejects(() => sendChat(ctx(owner), { machine_id: "studio", option: options[0], board_id: "gamma", text: "hi" }), /does not reach/);
{
  const about = await sendChat(ctx(owner), { machine_id: "studio", option: options[0], board_id: "beta", text: "What is Beta for?" });
  assert.equal(about.chat.focus_board, "beta");
  const aboutId = about.chat.chat_id;
  // A second message before the machine takes the turn joins it.
  const joined = await sendChat(ctx(owner), { chat_id: aboutId, text: "And who works it?" });
  assert.equal(joined.steered, true);
  assert.equal(joined.chat.status, "queued");
  const turn = await claimChat(ctx(machine("studio")), { chat_id: aboutId });
  assert.equal(turn.focus, "beta");
  assert.equal(turn.boards[0].project_id, "beta", "the board it is about comes first");
  assert.deepEqual(turn.pending.map((m) => m.text), ["What is Beta for?", "And who works it?"]);

  // --- steering: a message while the agent answers reaches that turn ---------------------
  published.length = 0;
  const steer = await sendChat(ctx(owner), { chat_id: aboutId, text: "Keep it short." });
  assert.equal(steer.steered, true);
  assert.equal(steer.chat.status, "running", "the turn goes on");
  assert.ok(published.some((p) => p.channel === "machine.studio" && p.payload.t === "chat_steer"), "the machine is told");
  assert.ok(!published.some((p) => p.channel === "machine.studio" && p.payload.t === "chat"), "no second turn is queued for it");
  assert.equal((await chatActivity(ctx(machine("studio")), { chat_id: aboutId, turn_id: turn.turn_id, line: "x" })).steer, true, "the activity answer says so too");
  await assert.rejects(() => steerChat(ctx(machine("studio")), { chat_id: aboutId, turn_id: "turn_other" }), /no longer/);
  assert.deepEqual((await steerChat(ctx(machine("studio")), { chat_id: aboutId, turn_id: turn.turn_id })).messages.map((m) => m.text), ["Keep it short."]);
  assert.deepEqual((await steerChat(ctx(machine("studio")), { chat_id: aboutId, turn_id: turn.turn_id })).messages, [], "shown once");
  assert.equal((await chatActivity(ctx(machine("studio")), { chat_id: aboutId, turn_id: turn.turn_id, line: "x" })).steer, false);
  assert.equal(table("chat_messages").get([...table("chat_messages").keys()].find((k) => table("chat_messages").get(k).text === "Keep it short.")).steer, true);

  // Steering the session never saw gets a turn of its own when this one ends.
  await sendChat(ctx(owner), { chat_id: aboutId, text: "Also: list its machines." });
  const ended = await replyChat(ctx(machine("studio")), { chat_id: aboutId, turn_id: turn.turn_id, text: "Beta is the billing service.", session: "s-about" });
  assert.equal(ended.again, true);
  assert.equal(table("chats").get(aboutId).status, "queued");
  const next = await claimChat(ctx(machine("studio")), { chat_id: aboutId });
  assert.deepEqual(next.pending.map((m) => m.text), ["Also: list its machines."], "only what it has not been shown");
  assert.equal(next.session, "s-about");

  // A stopped turn is not followed by another; what it missed waits for the next message.
  await sendChat(ctx(owner), { chat_id: aboutId, text: "Never mind that." });
  await stopChat(ctx(owner), { chat_id: aboutId });
  assert.equal((await replyChat(ctx(machine("studio")), { chat_id: aboutId, turn_id: next.turn_id, text: "Stopped.", failed: true })).again, false);
  assert.equal(table("chats").get(aboutId).status, "idle");
  await sendChat(ctx(owner), { chat_id: aboutId, text: "OK, go on." });
  assert.deepEqual((await claimChat(ctx(machine("studio")), { chat_id: aboutId })).pending.map((m) => m.text), ["Never mind that.", "OK, go on."]);

  // A chat from before the row counted what its agent was shown: what follows the last answer is new.
  await replyChat(ctx(machine("studio")), { chat_id: aboutId, turn_id: table("chats").get(aboutId).turn_id, text: "Going on." });
  const legacy = { ...table("chats").get(aboutId) };
  delete legacy.seen_seq;
  delete legacy.last_user_seq;
  await store.putOne("chats", aboutId, legacy);
  await sendChat(ctx(owner), { chat_id: aboutId, text: "Last one." });
  const old = { ...table("chats").get(aboutId) };
  delete old.seen_seq;
  await store.putOne("chats", aboutId, old);
  assert.deepEqual((await claimChat(ctx(machine("studio")), { chat_id: aboutId })).pending.map((m) => m.text), ["Last one."]);

  // Deleting a chat tells its machine, which removes the chat's folder.
  published.length = 0;
  await deleteChat(ctx(owner), { chat_id: aboutId });
  assert.ok(published.some((p) => p.channel === "machine.studio" && p.payload.t === "chat_deleted" && p.payload.chat_id === aboutId));
}

// --- files ------------------------------------------------------------------------------------
{
  const upload = async (who, name, extra = {}) => {
    const f = await attachChatFile(ctx(who), { name, content_type: "image/png", size: 10, ...extra });
    blobs.add(table("chat_files").get(f.file_id).blob_id);
    return f.file_id;
  };
  const shot = await upload(member, "shot.png");
  const log = await upload(member, "run.log");
  const late = (await attachChatFile(ctx(member), { name: "late.png", size: 10 })).file_id; // never uploaded
  await assert.rejects(() => sendChat(ctx(member), { machine_id: "studio", option: options[0], file_ids: [late] }), /not finished uploading/);
  await assert.rejects(() => sendChat(ctx(stranger), { machine_id: "studio", option: options[0], file_ids: [shot] }), /not found/);
  const sent = await sendChat(ctx(member), { machine_id: "studio", option: options[0], file_ids: [shot, log] });
  const fid = sent.chat.chat_id;
  assert.equal(sent.chat.title, "shot.png, run.log", "a message of files alone is titled by them");
  assert.equal(table("chat_files").get(shot).chat_id, fid, "files join the chat with their message");
  await assert.rejects(() => removeChatFile(ctx(member), { file_id: shot }), /goes with its chat/);
  await removeChatFile(ctx(member), { file_id: late });
  assert.ok(!table("chat_files").has(late), "an unsent file can be taken back");
  assert.match((await chatFileUrl(ctx(member), { file_id: shot })).url, /store/);
  await assert.rejects(() => chatFileUrl(ctx(owner), { file_id: shot }), /not found/, "your files are yours, not the machine owner's");

  const turn = await claimChat(ctx(machine("studio")), { chat_id: fid });
  assert.deepEqual(turn.pending[0].files.map((f) => [f.name, !!f.url]), [["shot.png", true], ["run.log", true]], "the agent gets each file to fetch");

  // The chat files a duty with one of them; the duty's attachment shares the chat's object.
  const filed = await mcp(fid, machine("studio"), "tools/call", { name: "duty_enqueue", arguments: { project_id: "alpha", title: "Fix the crash", brief: "See shot.png.", file_ids: [shot] } });
  assert.ok(!filed.isError, JSON.stringify(filed));
  assert.equal(filed.structuredContent.files.attached.length, 1);
  const dutyKey = filed.structuredContent.duty_id;
  const att = [...table("attachments").values()].find((a) => a.duty_id === dutyKey);
  assert.equal(att.blob_id, table("chat_files").get(shot).blob_id);
  assert.equal(att.shared, true);
  assert.equal(table("duties").get(dutyKey).attachment_count, 1);
  const foreign = await mcp(fid, machine("studio"), "tools/call", { name: "chat_attach", arguments: { duty_id: dutyKey, file_ids: ["cf_nope"] } });
  assert.match(foreign.structuredContent.failed[0].error, /not in this chat/);
  await replyChat(ctx(machine("studio")), { chat_id: fid, turn_id: turn.turn_id, text: "Filed." });
  // The person can attach one too.
  await attachFileToDuty(ctx(member), { chat_id: fid, file_id: log, duty_id: dutyKey });
  assert.equal(table("duties").get(dutyKey).attachment_count, 2);

  // Deleting the chat lets go of its files; an object goes only once nothing names it.
  const shotBlob = table("chat_files").get(shot).blob_id;
  const logBlob = table("chat_files").get(log).blob_id;
  await deleteChat(ctx(member), { chat_id: fid });
  assert.equal([...table("chat_files").values()].filter((f) => f.chat_id === fid).length, 0);
  assert.ok(blobs.has(shotBlob) && blobs.has(logBlob), "nothing is deleted at once");
  const later = Date.now() + 2 * 60 * 60 * 1000;
  assert.equal(await sweepReleasedBlobs(ctx(owner), later), 1, "only late.png, taken back before it was sent");
  assert.ok(blobs.has(shotBlob) && blobs.has(logBlob), "both are still on the duty");
  assert.equal(table("blob_gc").size, 0, "judged, and forgotten");

  // Removing the duty's attachment lets go of it in turn: now nothing names it.
  const logAtt = [...table("attachments").entries()].find(([, a]) => a.blob_id === logBlob)[0];
  await deleteAttachment(ctx(member), { attachment_id: logAtt });
  assert.ok(blobs.has(logBlob), "not deleted by the duty: it was shared");
  assert.equal(await sweepReleasedBlobs(ctx(owner), later), 1);
  assert.ok(!blobs.has(logBlob) && blobs.has(shotBlob));

  // A file only ever in a chat goes with it.
  const only = await upload(member, "only.txt");
  const solo = await sendChat(ctx(member), { machine_id: "studio", option: options[0], text: "just this", file_ids: [only] });
  const onlyBlob = table("chat_files").get(only).blob_id;
  await deleteChat(ctx(member), { chat_id: solo.chat.chat_id });
  assert.equal(await sweepReleasedBlobs(ctx(owner), Date.now()), 0, "not before its time");
  assert.equal(await sweepReleasedBlobs(ctx(owner), later), 1);
  assert.ok(!blobs.has(onlyBlob));

  // A duty or board removed deletes its own files at once, and lets go of shared ones.
  blobs.add("own-blob");
  blobs.add("shared-blob");
  await store.putOne("attachments", "a-own", { duty_id: "gone", project_id: "alpha", blob_id: "own-blob", created_at: 1 });
  await store.putOne("attachments", "a-shared", { duty_id: "gone", project_id: "alpha", blob_id: "shared-blob", shared: true, created_at: 1 });
  await store.putOne("chat_files", "cf-keeps", { owner_uid: "member", chat_id: "chat_other", blob_id: "shared-blob", name: "x", created_at: 1 });
  await sweepAttachmentPage(ctx(owner), { field: "duty_id", value: "gone" });
  assert.ok(!blobs.has("own-blob") && blobs.has("shared-blob"));
  assert.ok(table("blob_gc").has("shared-blob"));
  await sweepReleasedBlobs(ctx(owner), later);
  assert.ok(blobs.has("shared-blob"), "a chat still shows it");
  await store.delete("chat_files", ["cf-keeps"]);

  // And a file uploaded but never sent is swept after a day.
  const stale = await upload(member, "stale.png");
  const staleBlob = table("chat_files").get(stale).blob_id;
  assert.equal(await sweepStagedChatFiles(ctx(owner), Date.now()), 0);
  assert.equal(await sweepStagedChatFiles(ctx(owner), Date.now() + 25 * 60 * 60 * 1000), 1);
  assert.equal(await sweepReleasedBlobs(ctx(owner), Date.now() + 27 * 60 * 60 * 1000), 1);
  assert.ok(!blobs.has(staleBlob));
}

// --- files the agent shares, and going on with another agent ----------------------------------
{
  await store.putOne("machines", "k-den", { machine_id: "den", owner_uid: "owner", owner_name: "Owner", name: "den", agent_prefix: "m-den", agent_options: options });
  await store.putOne("machine_readiness", "den", ready);
  const started = await sendChat(ctx(owner), { machine_id: "studio", option: options[0], text: "Sum up Alpha in a file" });
  const cid = started.chat.chat_id;
  await assert.rejects(() => switchChat(ctx(owner), { chat_id: cid, machine_id: "den", option: options[0] }), /still answering/, "not mid-turn");
  const t1 = await claimChat(ctx(machine("studio")), { chat_id: cid });
  const share = (who, name, turn = t1.turn_id) => shareChatFile(ctx(machine(who)), { chat_id: cid, turn_id: turn, name, content_type: "text/csv", size: 9 });
  await assert.rejects(() => share("den", "x.csv"), /not found/, "only the chat's machine shares into it");
  await assert.rejects(() => share("studio", "x.csv", "turn_other"), /no longer/);
  const report = await share("studio", "report.csv");
  blobs.add(table("chat_files").get(report.file_id).blob_id);
  const half = await share("studio", "half.csv"); // never uploaded
  await replyChat(ctx(machine("studio")), { chat_id: cid, turn_id: t1.turn_id, text: "Here it is.", session: "s1", file_ids: [report.file_id, half.file_id, "cf-not-this-chats"] });
  const answer = [...table("chat_messages").values()].find((m) => m.chat_id === cid && m.role === "agent");
  assert.deepEqual(answer.files.map((f) => f.name), ["report.csv"], "on the answer: what it shared and finished uploading");
  assert.equal((await chatFileUrl(ctx(owner), { file_id: report.file_id })).name, "report.csv", "the person's, like the files they send");
  await assert.rejects(() => chatFileUrl(ctx(member), { file_id: report.file_id }), /not found/);

  assert.deepEqual((await knownChats(ctx(machine("studio")), { chat_ids: [cid, "chat_gone"] })).chat_ids, [cid], "a machine keeps only its chats' folders");
  await assert.rejects(() => knownChats(ctx(owner), { chat_ids: [] }), /machine/i);

  await assert.rejects(() => switchChat(ctx(member), { chat_id: cid, machine_id: "den", option: options[0] }), /not found/, "only the chat's person");
  await assert.rejects(() => switchChat(ctx(owner), { chat_id: cid, machine_id: "old", option: options[0] }), /cannot chat yet/);
  await assert.rejects(() => switchChat(ctx(owner), { chat_id: cid, machine_id: "den", option: { agent: "codex" } }), /does not offer/);
  await assert.rejects(() => switchChat(ctx(owner), { chat_id: cid, machine_id: "nowhere", option: options[0] }), /not found/);
  published.length = 0;
  const moved = await switchChat(ctx(owner), { chat_id: cid, machine_id: "den", option: options[1] });
  assert.equal(moved.chat.machine_id, "den");
  assert.equal(table("chats").get(cid).session, "", "the new agent starts its own session");
  assert.ok(published.some((p) => p.channel === "machine.studio" && p.payload.t === "chat_moved" && p.payload.chat_id === cid), "the old machine lets go");
  assert.deepEqual((await knownChats(ctx(machine("studio")), { chat_ids: [cid] })).chat_ids, []);
  const notes = () => [...table("chat_messages").values()].filter((m) => m.chat_id === cid && m.role === "note");
  assert.match(notes()[0].text, /cursor on den/, "the conversation says so");
  await switchChat(ctx(owner), { chat_id: cid, machine_id: "den", option: options[1] });
  assert.equal(notes().length, 1, "the same agent again changes nothing");

  published.length = 0;
  await sendChat(ctx(owner), { chat_id: cid, text: "Go on" });
  assert.ok(published.some((p) => p.channel === "machine.den" && p.payload.t === "chat"), "the new machine is woken");
  await assert.rejects(() => claimChat(ctx(machine("studio")), { chat_id: cid }), /not found/);
  const t2 = await claimChat(ctx(machine("den")), { chat_id: cid });
  assert.equal(t2.session, "");
  assert.deepEqual(t2.option, options[1]);
  assert.ok(t2.recent.find((m) => m.role === "agent").files[0].url, "a session starting here fetches the earlier files");
  assert.deepEqual(t2.pending.map((m) => m.text), ["Go on"]);
  await replyChat(ctx(machine("den")), { chat_id: cid, turn_id: t2.turn_id, text: "Going on.", session: "s2" });
  await deleteChat(ctx(owner), { chat_id: cid });
  assert.ok(![...table("chat_files").values()].some((f) => f.chat_id === cid), "its shared files go with it");
}

// --- rename and delete ----------------------------------------------------------------------
assert.equal((await renameChat(ctx(member), { chat_id: id, title: "Alpha questions" })).chat.title, "Alpha questions");
await assert.rejects(() => deleteChat(ctx(owner), { chat_id: id }), /not found/);
await deleteChat(ctx(member), { chat_id: id });
assert.equal(table("chats").has(id), false);
assert.equal([...table("chat_messages").values()].filter((m) => m.chat_id === id).length, 0, "its messages go with it");

console.log("chats-check: ok");
