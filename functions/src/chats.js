// Chats: a person talking with an agent on a machine, outside any duty (docs/design/chats.md).
//
// A chat is a row the console reads and a conversation the agent keeps on its machine. Each message a
// person sends is one turn: the function queues it and wakes the machine, the machine claims it, runs
// the agent resuming the chat's conversation, and answers with the reply. While it runs, the agent's
// DutyBoard tools reach this function at /chat/mcp, where they act as the person — on the boards this
// chat reaches (`chatReach`), with the chat's tools only (mcp.js).
//
// Every change of a chat's row goes through `writeChat`, under its revision guard (row-write.js): a
// send, a claim, a reply and a stop can meet, and the row says which turn is in flight.

import { badRequest, conflict, forbidden, notFound, unavailable, str, clip } from "./http.js";
import { requireHuman, requireMachine } from "./identity.js";
import { guardInPlace, guardedDelete, guardedPut, lostRace, rowRev } from "./row-write.js";
import { isUniqueViolation, putOp, stripMeta } from "./store.js";
import { ulid } from "./ids.js";
import { enabledAgentOptions } from "./profile.js";
import { machinesPresent, publishMachine } from "./live.js";
import { boardsOf } from "./members.js";
import { publishUser } from "./notify.js";

export const CHAT_LOCKS = "chat_writes";
const CHAT = { locks: CHAT_LOCKS, projectOf: () => "" };
const ATTEMPTS = 6;

/** A turn whose machine has not answered in this long no longer holds the chat: the next send starts
 *  another. Longer than the daemon's own limit on a chat turn (30 minutes). */
export const TURN_MS = 40 * 60_000;
const MAX_CHATS = 500;
export const MAX_MESSAGES = 4000;
const MAX_USER_CHARS = 16_000;
const MAX_AGENT_CHARS = 64_000;
/** What the agent is given when its conversation is gone from the machine and must start again. */
const HISTORY = 20;
/** Boards one chat reaches, at most: a person's own boards and every shared one fit. */
const MAX_REACH = 150;
const MAX_OWN_BOARDS = 100;
const BOARDS_PER_LINKS_QUERY = 20;
const MAX_LINKS_PER_BOARD = 20;
const MAX_MACHINES = 60;
/** Agents nothing keeps from writing on a machine without the sandbox: only its owner chats with them. */
const UNCONFINED = new Set(["cursor", "antigravity"]);
/** The readiness item by which a dutyboard says it runs chats. */
export const CHATS_ITEM = "chats";

const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
const chatId = () => "chat_" + ulid();

/** Whether the chat has a turn in flight that still counts. */
export const turnLive = (chat, now = Date.now()) => (chat.status === "queued" || chat.status === "running") && now - (chat.turn_at || 0) < TURN_MS;

export function chatView(chat, now = Date.now()) {
  return {
    chat_id: chat.key,
    title: chat.title || "",
    machine_id: chat.machine_id,
    machine_name: chat.machine_name || "",
    machine_owner_name: chat.machine_owner_name || "",
    mine: chat.machine_owner_uid === chat.owner_uid,
    option: chat.option,
    status: turnLive(chat, now) ? chat.status : "idle",
    // A turn that stopped counting without a reply: the console says so rather than "working" forever.
    lapsed: !turnLive(chat, now) && (chat.status === "queued" || chat.status === "running"),
    last: chat.last || null,
    messages: chat.count || 0,
    created_at: chat.created_at,
    updated_at: chat.updated_at,
  };
}

const messageView = (m) => ({ message_id: m.key, role: m.role, text: m.text, seq: m.seq, at: m.at });

/**
 * Change chat `key`'s row: `change(row)` answers `{ set, ops }` or null, from the row as it is now
 * (read again on every attempt). Answers the row as written, or null.
 */
async function writeChat(ctx, key, change) {
  if (!(await guardInPlace(ctx, CHAT))) throw unavailable("chats cannot be changed right now: the datastore index that keeps two changes from undoing each other is not in place — try again shortly");
  for (let attempt = 1; ; attempt++) {
    const row = await ctx.store.get("chats", key);
    if (!row) return null;
    const out = change(stripMeta(row));
    if (!out) return null;
    const now = Date.now();
    const ops = out.ops || [];
    const write = out.remove ? { ops: guardedDelete(CHAT, "chats", key, row, now), next: null } : guardedPut(CHAT, "chats", key, row, out.set, now);
    try {
      await ctx.store.transaction([...ops, ...write.ops]);
      return write.next ? { ...write.next, key } : { ...stripMeta(row), key, removed: true };
    } catch (err) {
      if (!isUniqueViolation(err) || !(await lostRace(ctx, CHAT, key, rowRev(row), await ctx.store.get("chats", key)))) throw err;
      if (attempt >= ATTEMPTS) throw conflict("this chat was being changed by several requests at once — try again");
    }
  }
}

// --- who reaches what ------------------------------------------------------------------------

/** Every board `uid` owns or is a member of, by id: `{ project_id, name, role }`. */
async function boardsOfPerson(ctx, uid) {
  const [{ rows: owned }, shared] = await Promise.all([
    ctx.store.query("projects", { where: [{ field: "owner_uid", op: "=", value: uid }], limit: MAX_OWN_BOARDS }),
    boardsOf(ctx, uid),
  ]);
  const out = new Map(owned.map((p) => [p.key, { project_id: p.key, name: p.name || p.key, role: "owner" }]));
  const found = shared.length ? await ctx.store.getMany("projects", shared) : new Map();
  for (const id of shared) {
    const p = found.get(id);
    if (p && !out.has(id)) out.set(id, { project_id: id, name: p.name || id, role: "member" });
  }
  return out;
}

/** The machine links of these boards. */
async function linksOfBoards(ctx, ids) {
  const pages = await Promise.all(
    chunks(ids, BOARDS_PER_LINKS_QUERY).map((part) =>
      ctx.store.query("machine_links", { where: [{ field: "project_id", op: "in", value: part }], limit: part.length * MAX_LINKS_PER_BOARD }),
    ),
  );
  return pages.flatMap((p) => p.rows);
}

/**
 * The boards a chat of `uid` on `machine` reaches: all of theirs on their own machine; on anyone
 * else's, those of theirs the machine is linked to. Someone else's machine reaches nothing of yours
 * it does not already work, so the tools that act as you there can do nothing its own key cannot.
 */
export async function chatReach(ctx, uid, machine) {
  const mine = await boardsOfPerson(ctx, uid);
  if (machine.owner_uid === uid) return new Map([...mine].slice(0, MAX_REACH));
  const { rows } = await ctx.store.query("machine_links", { where: [{ field: "machine_id", op: "=", value: machine.machine_id }], limit: 25 });
  const out = new Map();
  for (const l of rows) if (mine.has(l.project_id)) out.set(l.project_id, mine.get(l.project_id));
  return out;
}

/** The machine with this id, or null. */
async function machineById(ctx, id) {
  const { rows } = await ctx.store.query("machines", { where: [{ field: "machine_id", op: "=", value: id }], limit: 1 });
  const m = rows[0];
  return m && !m.revoked ? m : null;
}

function readinessFacts(report) {
  const items = (report && report.items) || [];
  const item = (key) => items.find((it) => it.key === key);
  return {
    chats: !!item(CHATS_ITEM),
    sandboxed: (item("sandbox") || {}).state === "ok",
    ready: new Set(items.filter((it) => it.state === "ok").map((it) => it.key)),
  };
}

/** The agent options `uid` may chat with on `machine`: its enabled ones, less those nothing confines when it is not theirs. */
function chatOptions(machine, facts, uid) {
  const enabled = enabledAgentOptions(machine.agent_options) ??
    ["claude-code", "codex", "cursor", "antigravity"].filter((a) => facts.ready.has(a)).map((agent) => ({ agent, model: "", effort: "" }));
  const own = machine.owner_uid === uid;
  return enabled.filter((o) => own || facts.sandboxed || !UNCONFINED.has(o.agent));
}

const sameOption = (a, b) => a.agent === b.agent && (a.model || "") === (b.model || "") && (a.effort || "") === (b.effort || "");

// --- the console's routes --------------------------------------------------------------------

/**
 * `POST /chats/agents` — the machines the caller can chat on, each with its agent options and the
 * boards a chat there reaches. Their own, and every machine linked to a board they own or are on.
 */
export async function chatAgents(ctx) {
  const caller = requireHuman(ctx.caller);
  const boards = await boardsOfPerson(ctx, caller.uid);
  const [{ rows: own }, links] = await Promise.all([
    ctx.store.query("machines", { where: [{ field: "owner_uid", op: "=", value: caller.uid }], limit: 20 }),
    linksOfBoards(ctx, [...boards.keys()]),
  ]);
  const byId = new Map(own.filter((m) => !m.revoked).map((m) => [m.machine_id, m]));
  const others = [...new Set(links.map((l) => l.machine_id))].filter((id) => !byId.has(id)).slice(0, MAX_MACHINES);
  for (const part of chunks(others, 80)) {
    const { rows } = await ctx.store.query("machines", { where: [{ field: "machine_id", op: "in", value: part }], limit: part.length });
    for (const m of rows) if (!m.revoked) byId.set(m.machine_id, m);
  }
  const ids = [...byId.keys()];
  const [present, readiness] = await Promise.all([machinesPresent(ctx, ids), ids.length ? ctx.store.getMany("machine_readiness", ids) : new Map()]);
  const linked = new Map();
  for (const l of links) {
    if (!linked.has(l.machine_id)) linked.set(l.machine_id, []);
    linked.get(l.machine_id).push(l.project_id);
  }
  const machines = [...byId.values()].map((m) => {
    const mine = m.owner_uid === caller.uid;
    const facts = readinessFacts(readiness.get(m.machine_id));
    const reach = mine ? [...boards.keys()] : [...new Set(linked.get(m.machine_id) || [])].filter((id) => boards.has(id));
    return {
      machine_id: m.machine_id,
      name: m.name || "",
      owner_name: m.owner_name || "",
      mine,
      online: present.get(m.machine_id) ?? null,
      chats: facts.chats,
      sandboxed: facts.sandboxed,
      options: chatOptions(m, facts, caller.uid),
      boards: reach.slice(0, MAX_REACH).map((id) => boards.get(id)),
    };
  }).filter((m) => m.mine || m.boards.length);
  machines.sort((a, b) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name));
  return { machines };
}

/** The caller's chat, or a 404 — someone else's reads as missing. */
async function ownChat(ctx, caller, id) {
  const key = str(id, "chat_id", { required: true, max: 40 });
  const chat = await ctx.store.get("chats", key);
  if (!chat || chat.owner_uid !== caller.uid) throw notFound(`chat '${key}' not found`);
  return chat;
}

/**
 * `POST /chats/send` — `{ text, chat_id }` to continue a chat, or `{ text, machine_id, option }` to
 * start one. Saves the message, queues the turn and wakes the machine. One turn at a time.
 */
export async function sendChat(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const text = str(body.text, "text", { required: true, max: MAX_USER_CHARS }).trim();
  if (!text) throw badRequest("'text' is empty");
  const now = Date.now();
  const existing = body.chat_id ? await ownChat(ctx, caller, body.chat_id) : null;
  let key = existing ? existing.key : null;
  const machine = await machineById(ctx, existing ? existing.machine_id : str(body.machine_id, "machine_id", { required: true, max: 40 }));
  if (!machine) throw notFound(key ? "this chat's machine was removed — start a chat on another" : "that machine was not found");
  const [reach, report] = await Promise.all([chatReach(ctx, caller.uid, machine), ctx.store.get("machine_readiness", machine.machine_id)]);
  if (machine.owner_uid !== caller.uid && !reach.size) throw notFound(key ? "you no longer share a board with this chat's machine" : "that machine was not found");
  const facts = readinessFacts(report);
  if (!facts.chats) throw conflict(`${machine.name} runs a dutyboard that cannot chat yet — update it`);

  if (!key) {
    const option = body.option && typeof body.option === "object" ? { agent: str(body.option.agent, "option.agent", { required: true, max: 40 }), model: str(body.option.model, "option.model", { max: 120 }), effort: str(body.option.effort, "option.effort", { max: 40 }) } : null;
    if (!option) throw badRequest("'option' is required for a new chat: one of the machine's agent options");
    if (!chatOptions(machine, facts, caller.uid).some((o) => sameOption(o, option))) throw badRequest(`${machine.name} does not offer that agent for chats`);
    const count = await ctx.store.countAtMost("chats", [{ field: "owner_uid", op: "=", value: caller.uid }], MAX_CHATS);
    if (count >= MAX_CHATS) throw conflict(`you have ${MAX_CHATS} chats — delete some first`);
    key = chatId();
    await ctx.store.putOne("chats", key, {
      owner_uid: caller.uid,
      owner_name: caller.name || "",
      machine_id: machine.machine_id,
      machine_name: machine.name || "",
      machine_owner_uid: machine.owner_uid,
      machine_owner_name: machine.owner_name || "",
      option,
      title: clip(text.replace(/\s+/g, " "), 80),
      session: "",
      status: "idle",
      turn_id: "",
      turn_at: 0,
      count: 0,
      last: null,
      rev: 0,
      created_at: now,
      updated_at: now,
    });
  }

  const turn = "turn_" + ulid(now);
  const written = await writeChat(ctx, key, (chat) => {
    if (turnLive(chat, Date.now())) throw conflict("the agent is still answering — wait for it, or stop it");
    if ((chat.count || 0) >= MAX_MESSAGES) throw conflict(`this chat has ${MAX_MESSAGES} messages — start another`);
    const seq = (chat.count || 0) + 1;
    return {
      set: { status: "queued", turn_id: turn, turn_at: now, count: seq, last: { role: "user", text: clip(text, 200) }, updated_at: now },
      ops: [putOp("chat_messages", ulid(now), { owner_uid: caller.uid, chat_id: key, role: "user", text, seq, at: now })],
    };
  });
  if (!written) throw notFound(`chat '${key}' not found`);
  await publishMachine(ctx, machine.machine_id, { t: "chat", chat_id: key });
  await publishUser(ctx, caller.uid, { t: "chat", chat_id: key, status: "queued" });
  return { chat: chatView(written), machine_online: (await machinesPresent(ctx, [machine.machine_id])).get(machine.machine_id) ?? null };
}

/** `POST /chats/stop` — `{ chat_id }`. Stops the turn in flight; the machine answers that it stopped. */
export async function stopChat(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const chat = await ownChat(ctx, caller, body.chat_id);
  const now = Date.now();
  const written = await writeChat(ctx, chat.key, (row) => {
    if (row.status === "idle") return null;
    // A turn the machine has not claimed is simply taken back; a running one is the machine's to end,
    // and until it answers the row says it is stopping.
    if (row.status === "queued" || !turnLive(row, now)) return { set: { status: "idle", turn_id: "", updated_at: now } };
    return { set: { stopping: true, updated_at: now } };
  });
  if (chat.status !== "idle") await publishMachine(ctx, chat.machine_id, { t: "chat_stop", chat_id: chat.key, turn_id: chat.turn_id });
  await publishUser(ctx, caller.uid, { t: "chat", chat_id: chat.key, status: written ? chatView(written).status : "idle" });
  return { chat: chatView(written || chat) };
}

/** `POST /chats/rename` — `{ chat_id, title }`. */
export async function renameChat(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const chat = await ownChat(ctx, caller, body.chat_id);
  const title = str(body.title, "title", { required: true, max: 80 }).trim();
  if (!title) throw badRequest("'title' is empty");
  const written = await writeChat(ctx, chat.key, () => ({ set: { title, updated_at: Date.now() } }));
  return { chat: chatView(written || chat) };
}

/** `POST /chats/delete` — `{ chat_id }`. Its messages, then the chat; a turn in flight is stopped. */
export async function deleteChat(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const chat = await ownChat(ctx, caller, body.chat_id);
  for (;;) {
    const { rows } = await ctx.store.query("chat_messages", {
      where: [{ field: "owner_uid", op: "=", value: caller.uid }, { field: "chat_id", op: "=", value: chat.key }],
      limit: 200,
      keys_only: true,
    });
    if (!rows.length) break;
    await ctx.store.delete("chat_messages", rows.map((r) => r.key));
    if (rows.length < 200) break;
  }
  await writeChat(ctx, chat.key, () => ({ remove: true }));
  if (turnLive(chat)) await publishMachine(ctx, chat.machine_id, { t: "chat_stop", chat_id: chat.key, turn_id: chat.turn_id });
  await publishUser(ctx, caller.uid, { t: "chat", chat_id: chat.key, status: "deleted" });
  return { ok: true };
}

// --- the machine's routes --------------------------------------------------------------------

/** The chat named in a machine's call: on this machine, else missing. */
async function machineChat(ctx, body) {
  const caller = requireMachine(ctx.caller);
  const key = str(body.chat_id, "chat_id", { required: true, max: 40 });
  const chat = await ctx.store.get("chats", key);
  if (!chat || chat.machine_id !== caller.machineId) throw notFound(`chat '${key}' not found`);
  return { caller, chat };
}

const sameTurn = (chat, body) => !!chat.turn_id && chat.turn_id === str(body.turn_id, "turn_id", { required: true, max: 40 });

/** Queued chats on this machine, for its poll: what a live event that went astray would have said. */
export async function queuedChats(ctx, machineId) {
  const { rows } = await ctx.store.query("chats", {
    where: [{ field: "machine_id", op: "=", value: machineId }, { field: "status", op: "=", value: "queued" }],
    limit: 10,
  });
  const now = Date.now();
  return rows.filter((c) => turnLive(c, now)).map((c) => c.key);
}

/**
 * `POST /machine/chat/claim` — `{ chat_id }`. Takes the queued turn and answers what the agent needs:
 * the conversation to resume, the messages since its last reply, the recent history (for a session
 * that must start again), who it is talking with and the boards it reaches.
 */
export async function claimChat(ctx, body) {
  const { caller, chat } = await machineChat(ctx, body);
  const reach = await chatReach(ctx, chat.owner_uid, caller.machineRow);
  if (caller.machineRow.owner_uid !== chat.owner_uid && !reach.size) {
    await writeChat(ctx, chat.key, (row) => (row.status === "queued" ? { set: { status: "idle", turn_id: "", updated_at: Date.now() } } : null));
    throw forbidden("the person no longer shares a board with this machine");
  }
  const now = Date.now();
  const written = await writeChat(ctx, chat.key, (row) => {
    if (row.status !== "queued" || !turnLive(row, now)) throw conflict("this chat has no turn waiting");
    return { set: { status: "running", turn_at: now, stopping: false, turn_reach: [...reach.keys()], updated_at: now } };
  });
  if (!written) throw notFound(`chat '${chat.key}' not found`);
  const { rows } = await ctx.store.query("chat_messages", {
    where: [{ field: "owner_uid", op: "=", value: chat.owner_uid }, { field: "chat_id", op: "=", value: chat.key }],
    order: [{ field: "seq", dir: "desc" }],
    limit: HISTORY,
  });
  const recent = rows.reverse().map(messageView);
  const lastAgent = recent.findLastIndex((m) => m.role === "agent");
  await publishUser(ctx, chat.owner_uid, { t: "chat", chat_id: chat.key, status: "running" });
  return {
    chat_id: chat.key,
    turn_id: written.turn_id,
    session: written.session || "",
    option: written.option,
    person: written.owner_name || "",
    own: written.machine_owner_uid === written.owner_uid,
    pending: recent.slice(lastAgent + 1).filter((m) => m.role === "user"),
    recent,
    boards: [...reach.values()],
  };
}

/** `POST /machine/chat/activity` — `{ chat_id, turn_id, line }`. What the agent is doing, to the
 *  person's open tabs. Not stored: it is gone by the reply. */
export async function chatActivity(ctx, body) {
  const { chat } = await machineChat(ctx, body);
  if (!sameTurn(chat, body) || chat.status !== "running") return { ok: false };
  await publishUser(ctx, chat.owner_uid, { t: "chat_activity", chat_id: chat.key, line: clip(str(body.line, "line", { max: 600 }), 280) });
  return { ok: true, stopping: !!chat.stopping };
}

/**
 * `POST /machine/chat/reply` — `{ chat_id, turn_id, text, session?, failed? }`. Ends the turn: the
 * agent's answer (or why there is none) becomes the chat's next message, and the conversation the
 * next turn resumes is kept.
 */
export async function replyChat(ctx, body) {
  const { chat } = await machineChat(ctx, body);
  const failed = body.failed === true;
  const text = str(body.text, "text", { max: MAX_AGENT_CHARS }).trim() || (failed ? "The agent stopped without answering." : "(no answer)");
  const session = str(body.session, "session", { max: 200 });
  const now = Date.now();
  const written = await writeChat(ctx, chat.key, (row) => {
    if (!sameTurn(row, body) || row.status !== "running") throw conflict("this turn is no longer the chat's");
    const seq = (row.count || 0) + 1;
    return {
      set: { status: "idle", turn_id: "", stopping: false, turn_reach: [], ...(session ? { session } : {}), count: seq, last: { role: failed ? "error" : "agent", text: clip(text, 200) }, updated_at: now },
      ops: [putOp("chat_messages", ulid(now), { owner_uid: row.owner_uid, chat_id: chat.key, role: failed ? "error" : "agent", text, seq, at: now })],
    };
  });
  if (!written) throw notFound(`chat '${chat.key}' not found`);
  await publishUser(ctx, chat.owner_uid, { t: "chat", chat_id: chat.key, status: "idle" });
  return { ok: true };
}

/**
 * The caller a chat's tools run as: the person, limited to the boards this turn reaches. A human
 * caller, so every handler's own board check applies; `reach` narrows it (identity.js). Only while
 * the chat has a turn running on the calling machine.
 */
export async function chatCaller(ctx, chatIdValue) {
  const caller = requireMachine(ctx.caller);
  if (caller.kind !== "machine") throw forbidden("a chat's tools are called without naming a board");
  const key = str(chatIdValue, "x-dutyboard-chat", { required: true, max: 40 });
  const chat = await ctx.store.get("chats", key);
  if (!chat || chat.machine_id !== caller.machineId) throw notFound(`chat '${key}' not found`);
  if (chat.status !== "running" || !turnLive(chat)) throw conflict("this chat is not running a turn on this machine");
  return {
    kind: "human",
    uid: chat.owner_uid,
    name: `${chat.owner_name || "someone"} via chat`,
    email: "",
    claims: {},
    chat: key,
    reach: new Set(chat.turn_reach || []),
  };
}

/** The `chat_boards` tool: the boards this chat reaches, and whether this machine has each one's files. */
export async function chatBoards(ctx) {
  const reach = ctx.caller.reach || new Set();
  const found = reach.size ? await ctx.store.getMany("projects", [...reach]) : new Map();
  return {
    boards: [...reach].map((id) => found.get(id)).filter(Boolean).map((p) => ({
      project_id: p.key,
      name: p.name || p.key,
      role: p.owner_uid === ctx.caller.uid ? "owner" : "member",
      description: clip((p.profile && p.profile.description) || "", 300),
      repo_url: (p.profile && p.profile.repo_url) || "",
    })),
  };
}
