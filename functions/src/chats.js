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

import { HttpError, badRequest, conflict, forbidden, notFound, unavailable, str, clip } from "./http.js";
import { projectOfDuty, requireHuman, requireMachine, resolveProject } from "./identity.js";
import { guardInPlace, guardedDelete, guardedPut, lostRace, rowRev } from "./row-write.js";
import { deleteOp, isUniqueViolation, putOp, stripMeta } from "./store.js";
import { ulid } from "./ids.js";
import { enabledAgentOptions } from "./profile.js";
import { machinesPresent, publishMachine } from "./live.js";
import { boardsOf } from "./members.js";
import { publishUser } from "./notify.js";
import { cancelDuty, deleteDuty, reopenDuty, updateDuty } from "./duties.js";
import { writeMemory } from "./memory.js";
import { createSchedule, deleteSchedule, updateSchedule } from "./schedules.js";
import { MAX_BYTES, attachStored, blobUrl, releaseBlobOps } from "./attachments.js";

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
    focus_board: chat.focus_board || "",
    open_cards: (chat.open_cards || []).length,
    messages: chat.count || 0,
    created_at: chat.created_at,
    updated_at: chat.updated_at,
  };
}

const messageView = (m) => ({ message_id: m.key, role: m.role, text: m.text, seq: m.seq, at: m.at, ...(m.files?.length ? { files: m.files } : {}) });

// --- files -----------------------------------------------------------------------------------
//
// A person attaches files to a message: each is uploaded first (`/chats/attach`, a URL the browser PUTs
// to, as a duty's files are), then named in the send. Until then it belongs to no chat (`chat_id: ""`)
// and is swept after a day. A chat's file can be attached to a duty, which then shares its object
// (attachments.js): deleting the chat lets go of its files, and an object goes only once nothing names it.

const MAX_FILES_PER_MESSAGE = 10;
const MAX_CHAT_FILES = 200;
const MAX_STAGED = 20;
const STAGED_FOR_MS = 24 * 60 * 60 * 1000;
const fileId = () => "cf_" + ulid();
const fileView = (f) => ({ file_id: f.key, name: f.name, content_type: f.content_type, size: f.size });

function requireBlob(ctx) {
  if (!ctx.env.blob || !ctx.cfg.blobInstance) throw badRequest("files are not configured for this deployment (no blob instance)");
  return { instance: ctx.cfg.blobInstance };
}

/** The caller's file, or a 404. */
async function ownFile(ctx, caller, id) {
  const key = str(id, "file_id", { required: true, max: 40 });
  const file = await ctx.store.get("chat_files", key);
  if (!file || file.owner_uid !== caller.uid) throw notFound(`file '${key}' not found`);
  return file;
}

/** Messages with a download URL on each file, for an agent about to read them. */
async function withFileUrls(ctx, messages) {
  if (!messages.some((m) => m.files?.length) || !ctx.env.blob || !ctx.cfg.blobInstance) return messages;
  const ids = [...new Set(messages.flatMap((m) => (m.files || []).map((f) => f.file_id)))];
  const rows = await ctx.store.getMany("chat_files", ids);
  const urls = new Map(await Promise.all(ids.map(async (id) => [id, rows.get(id) ? await blobUrl(ctx, rows.get(id).blob_id) : null])));
  return messages.map((m) => (m.files?.length ? { ...m, files: m.files.map((f) => ({ ...f, url: urls.get(f.file_id)?.url || null })) } : m));
}

/**
 * `POST /chats/attach` — `{ name, content_type, size, chat_id? }`. A file for the next message: answers
 * its id and the URL to PUT the bytes to. It joins a chat when a message names it.
 */
export async function attachChatFile(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const target = requireBlob(ctx);
  if (body.chat_id) await ownChat(ctx, caller, body.chat_id);
  const name = str(body.name, "name", { required: true, max: 200 });
  const contentType = str(body.content_type, "content_type", { max: 120, fallback: "application/octet-stream" }) || "application/octet-stream";
  const size = Number(body.size);
  if (!Number.isFinite(size) || size <= 0) throw badRequest("'size' must be the file's size in bytes");
  if (size > MAX_BYTES) throw badRequest(`'${name}' is ${(size / 1048576).toFixed(1)}MB — the limit is ${MAX_BYTES / 1048576}MB`);
  const staged = await ctx.store.countAtMost("chat_files", [{ field: "owner_uid", op: "=", value: caller.uid }, { field: "chat_id", op: "=", value: "" }], MAX_STAGED);
  if (staged >= MAX_STAGED) throw conflict(`${MAX_STAGED} files are waiting to be sent — send or remove some first`);
  const stored = await ctx.env.blob.uploadUrl(target, { name, size, contentType, public: false, meta: { chat_owner: caller.uid } });
  const key = fileId();
  await ctx.store.putOne("chat_files", key, { owner_uid: caller.uid, chat_id: "", blob_id: stored.id, name, content_type: contentType, size, created_at: Date.now() });
  return {
    file_id: key,
    upload_url: stored.upload_url,
    method: "PUT",
    required_headers: stored.required_headers || { "content-type": contentType },
    expires_at: stored.expires_at,
    size,
  };
}

/**
 * `POST /machine/chat/share` — `{ chat_id, turn_id, name, content_type, size }`. A file the agent made,
 * shared from its folder (the `chat_share` tool, which the machine answers): the chat's from the
 * start, the person's like those they send, and on the answer that names it (`replyChat`).
 */
export async function shareChatFile(ctx, body) {
  const { chat } = await machineChat(ctx, body);
  if (!sameTurn(chat, body) || chat.status !== "running") throw conflict("this turn is no longer the chat's");
  const target = requireBlob(ctx);
  const name = str(body.name, "name", { required: true, max: 200 });
  const contentType = str(body.content_type, "content_type", { max: 120, fallback: "application/octet-stream" }) || "application/octet-stream";
  const size = Number(body.size);
  if (!Number.isFinite(size) || size <= 0) throw badRequest("'size' must be the file's size in bytes");
  if (size > MAX_BYTES) throw badRequest(`'${name}' is ${(size / 1048576).toFixed(1)}MB — the limit is ${MAX_BYTES / 1048576}MB`);
  const held = await ctx.store.countAtMost("chat_files", [{ field: "owner_uid", op: "=", value: chat.owner_uid }, { field: "chat_id", op: "=", value: chat.key }], MAX_CHAT_FILES);
  if (held >= MAX_CHAT_FILES) throw conflict(`this chat holds ${MAX_CHAT_FILES} files`);
  const stored = await ctx.env.blob.uploadUrl(target, { name, size, contentType, public: false, meta: { chat_owner: chat.owner_uid } });
  const key = fileId();
  await ctx.store.putOne("chat_files", key, { owner_uid: chat.owner_uid, chat_id: chat.key, blob_id: stored.id, name, content_type: contentType, size, by_agent: true, turn_id: chat.turn_id, created_at: Date.now() });
  return { file_id: key, upload_url: stored.upload_url, method: "PUT", required_headers: stored.required_headers || { "content-type": contentType }, expires_at: stored.expires_at, size };
}

/** `POST /chats/file` — `{ file_id }`. A short-lived URL to one of your files. */
export async function chatFileUrl(ctx, body) {
  const caller = requireHuman(ctx.caller);
  requireBlob(ctx);
  const file = await ownFile(ctx, caller, body.file_id);
  const found = await blobUrl(ctx, file.blob_id);
  if (!found) throw notFound(`'${file.name}' has not finished uploading`);
  return { ...fileView(file), ...found };
}

/** `POST /chats/file/remove` — `{ file_id }`. A file not sent yet, taken back. */
export async function removeChatFile(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const file = await ownFile(ctx, caller, body.file_id);
  if (file.chat_id) throw conflict("that file was sent: it goes with its chat");
  await ctx.store.transaction([deleteOp("chat_files", file.key), ...releaseBlobOps([file.blob_id])]);
  return { ok: true };
}

/** A chat's file attached to a duty, as `ctx.caller`: the person, or their chat on its boards. */
async function fileToDuty(ctx, chatKey, uid, id, dutyId) {
  const key = str(id, "file_id", { required: true, max: 40 });
  const file = await ctx.store.get("chat_files", key);
  if (!file || file.owner_uid !== uid || file.chat_id !== chatKey) throw notFound(`file '${key}' is not in this chat`);
  if (!(await blobUrl(ctx, file.blob_id))) throw conflict(`'${file.name}' has not finished uploading`);
  return attachStored(ctx, str(dutyId, "duty_id", { required: true, max: 64 }), file, { chat_file_id: key });
}

/** `POST /chats/file/attach` — `{ chat_id, file_id, duty_id }`. One of the chat's files on a duty. */
export async function attachFileToDuty(ctx, body) {
  const caller = requireHuman(ctx.caller);
  requireBlob(ctx);
  const chat = await ownChat(ctx, caller, body.chat_id);
  return fileToDuty(ctx, chat.key, caller.uid, body.file_id, body.duty_id);
}

/** The chat tool's half: files of the chat running this turn onto a duty. Answers what went, and what did not. */
export async function chatFilesToDuty(ctx, dutyId, fileIds) {
  if (!ctx.caller.chat) throw forbidden("only a chat attaches its files");
  requireBlob(ctx);
  const ids = Array.isArray(fileIds) ? [...new Set(fileIds.map(String))].slice(0, MAX_FILES_PER_MESSAGE) : [];
  const attached = [];
  const failed = [];
  for (const id of ids) {
    try {
      attached.push(await fileToDuty(ctx, ctx.caller.chat, ctx.caller.uid, id, dutyId));
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      failed.push({ file_id: id, error: err.message });
    }
  }
  return { attached, ...(failed.length ? { failed } : {}) };
}

/** The clock's share: files uploaded for a message that was never sent. */
export async function sweepStagedChatFiles(ctx, now = Date.now()) {
  const { rows } = await ctx.store.query("chat_files", {
    where: [{ field: "chat_id", op: "=", value: "" }, { field: "created_at", op: "<=", value: now - STAGED_FOR_MS }],
    order: [{ field: "created_at", dir: "asc" }],
    limit: 50,
  });
  if (rows.length) await ctx.store.transaction([...rows.map((r) => deleteOp("chat_files", r.key)), ...releaseBlobOps(rows.map((r) => r.blob_id), now)]);
  return rows.length;
}

// --- cards -----------------------------------------------------------------------------------
//
// A card is a chat message (`role: "card"`) the agent leaves through a tool rather than in its
// answer: a duty it filed (`kind: "duty"`), or a change it proposes (`kind: "propose"`) that only
// the person's click makes. The chat row lists the proposals still waiting (`open_cards`): taking
// one off that list, under the row's revision guard, is what lets a click act exactly once.

/** What a chat may propose, each run by the console's own route as the person who approves it. */
const PROPOSALS = {
  duty_cancel: { duty: true, keys: ["duty_id", "reason"], run: (ctx, b) => cancelDuty(ctx, b) },
  duty_reopen: { duty: true, keys: ["duty_id", "note"], run: (ctx, b) => reopenDuty(ctx, b) },
  duty_update: { duty: true, keys: ["duty_id", "title", "brief", "priority"], run: (ctx, b) => updateDuty(ctx, b) },
  duty_delete: { duty: true, keys: ["duty_id"], run: (ctx, b) => deleteDuty(ctx, b) },
  schedule_create: { keys: ["title", "brief", "cron", "priority", "expire_after_days", "check", "report", "one_pr"], run: (ctx, b) => createSchedule(ctx, b) },
  schedule_update: { keys: ["schedule_id", "title", "brief", "cron", "priority", "enabled", "expire_after_days", "check", "report", "one_pr"], run: (ctx, b) => updateSchedule(ctx, b) },
  schedule_delete: { keys: ["schedule_id"], run: (ctx, b) => deleteSchedule(ctx, b) },
  memory_write: { keys: ["body", "based_on"], run: (ctx, b) => writeMemory(ctx, b) },
};
export const PROPOSAL_ACTIONS = Object.keys(PROPOSALS);
/** Proposals waiting in one chat, and decisions kept for its next turn. */
const MAX_OPEN_CARDS = 20;
const MAX_CARD_ARGS = 48_000;

/** A card in the chat: its message, and the chat's count moved past it. `more` adds to the row's change. */
async function addCard(ctx, chatKey, text, card, more = () => ({})) {
  const now = Date.now();
  const id = ulid(now);
  const written = await writeChat(ctx, chatKey, (row) => {
    if ((row.count || 0) >= MAX_MESSAGES) throw conflict(`this chat has ${MAX_MESSAGES} messages — the person starts another`);
    const seq = (row.count || 0) + 1;
    return {
      set: { count: seq, updated_at: now, ...more(row, id) },
      ops: [putOp("chat_messages", id, { owner_uid: row.owner_uid, chat_id: chatKey, role: "card", text, card, seq, at: now })],
    };
  });
  if (!written) throw notFound(`chat '${chatKey}' not found`);
  await publishUser(ctx, written.owner_uid, { t: "chat", chat_id: chatKey, status: written.status });
  return id;
}

/** After a chat files a duty: a card for it in the transcript. Best-effort — the duty is filed either way. */
export async function cardForDuty(ctx, filed, body) {
  if (!ctx.caller.chat || !filed || !filed.duty_id) return;
  try {
    const title = clip(String(body.title || ""), 200);
    await addCard(ctx, ctx.caller.chat, title || filed.duty_id, { kind: "duty", duty_id: filed.duty_id, project_id: String(body.project_id || "") });
  } catch (err) {
    console.log("chat duty card failed (ignored):", err && err.message);
  }
}

/**
 * The `chat_propose` tool: a change the person approves. Checked as far as it can be now — the board
 * is one this chat reaches, the duty is on it — and run only when they click, as them.
 */
export async function proposeChange(ctx, body) {
  if (!ctx.caller.chat) throw forbidden("only a chat proposes changes");
  const action = str(body.action, "action", { required: true, max: 40 });
  const spec = PROPOSALS[action];
  if (!spec) throw badRequest(`'action' is one of ${PROPOSAL_ACTIONS.join(", ")}`);
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store);
  const given = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
  const args = Object.fromEntries(spec.keys.filter((k) => Object.hasOwn(given, k)).map((k) => [k, given[k]]));
  if (JSON.stringify(args).length > MAX_CARD_ARGS) throw badRequest(`'args' is over ${MAX_CARD_ARGS} characters`);
  let duty = null;
  if (spec.duty) {
    const id = str(args.duty_id, "args.duty_id", { required: true, max: 64 });
    duty = await ctx.store.get("duties", id);
    if (!duty) throw notFound(`duty '${id}' not found`);
    await projectOfDuty(ctx.caller, duty, ctx.store);
    if (duty.project_id !== project.key) throw badRequest(`duty '${id}' is not on board '${project.key}'`);
  }
  const summary = str(body.summary, "summary", { required: true, max: 300 }).trim();
  if (!summary) throw badRequest("'summary' is empty");
  const card = {
    kind: "propose",
    action,
    project_id: project.key,
    project_name: project.name || project.key,
    ...(duty ? { duty_title: clip(duty.title || "", 200) } : {}),
    args,
    state: "pending",
  };
  const id = await addCard(ctx, ctx.caller.chat, summary, card, (row, cardId) => {
    const open = row.open_cards || [];
    if (open.length >= MAX_OPEN_CARDS) throw conflict(`${MAX_OPEN_CARDS} proposals already wait for the person in this chat — let them decide first`);
    return { open_cards: [...open, cardId] };
  });
  return { card_id: id, state: "pending", next: "The person approves or declines it on a card in the chat; their decision comes with their next message." };
}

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

/** Whether `uid` may chat on `machine` at all: theirs, or one whose owner shares its agents for chats. */
const openTo = (machine, uid) => machine.owner_uid === uid || machine.chats_shared !== false;
const CLOSED = "its owner has turned off chats from other people";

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
  }).filter((m) => m.mine || (m.boards.length && openTo(byId.get(m.machine_id), caller.uid)));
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
  const text = str(body.text, "text", { max: MAX_USER_CHARS }).trim();
  const now = Date.now();
  const existing = body.chat_id ? await ownChat(ctx, caller, body.chat_id) : null;
  let key = existing ? existing.key : null;
  // Files uploaded for this message: the caller's, not sent with another, and all there.
  const fileIds = Array.isArray(body.file_ids) ? [...new Set(body.file_ids.map(String))] : [];
  if (fileIds.length > MAX_FILES_PER_MESSAGE) throw badRequest(`at most ${MAX_FILES_PER_MESSAGE} files on one message`);
  const fileRows = fileIds.length ? await ctx.store.getMany("chat_files", fileIds) : new Map();
  const files = [];
  for (const id of fileIds) {
    const f = fileRows.get(id);
    if (!f || f.owner_uid !== caller.uid || (f.chat_id && f.chat_id !== key)) throw notFound(`file '${id}' not found`);
    if (!(await blobUrl(ctx, f.blob_id))) throw conflict(`'${f.name}' has not finished uploading`);
    files.push({ ...f, key: id });
  }
  if (!text && !files.length) throw badRequest("'text' is empty");
  if (files.length && existing) {
    const held = await ctx.store.countAtMost("chat_files", [{ field: "owner_uid", op: "=", value: caller.uid }, { field: "chat_id", op: "=", value: key }], MAX_CHAT_FILES);
    if (held + files.length > MAX_CHAT_FILES) throw conflict(`this chat holds ${MAX_CHAT_FILES} files — start another`);
  }
  const machine = await machineById(ctx, existing ? existing.machine_id : str(body.machine_id, "machine_id", { required: true, max: 40 }));
  if (!machine) throw notFound(key ? "this chat's machine was removed — start a chat on another" : "that machine was not found");
  const [reach, report] = await Promise.all([chatReach(ctx, caller.uid, machine), ctx.store.get("machine_readiness", machine.machine_id)]);
  if (machine.owner_uid !== caller.uid && !reach.size) throw notFound(key ? "you no longer share a board with this chat's machine" : "that machine was not found");
  if (!openTo(machine, caller.uid)) throw forbidden(`${machine.name}: ${CLOSED}`);
  const facts = readinessFacts(report);
  if (!facts.chats) throw conflict(`${machine.name} runs a dutyboard that cannot chat yet — update it`);

  if (!key) {
    const option = body.option && typeof body.option === "object" ? { agent: str(body.option.agent, "option.agent", { required: true, max: 40 }), model: str(body.option.model, "option.model", { max: 120 }), effort: str(body.option.effort, "option.effort", { max: 40 }) } : null;
    if (!option) throw badRequest("'option' is required for a new chat: one of the machine's agent options");
    if (!chatOptions(machine, facts, caller.uid).some((o) => sameOption(o, option))) throw badRequest(`${machine.name} does not offer that agent for chats`);
    const focus = str(body.board_id, "board_id", { max: 64 });
    if (focus && !reach.has(focus)) throw badRequest(`a chat on ${machine.name} does not reach board '${focus}'`);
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
      focus_board: focus || "",
      title: clip((text || files.map((f) => f.name).join(", ")).replace(/\s+/g, " "), 80),
      session: "",
      status: "idle",
      turn_id: "",
      turn_at: 0,
      count: 0,
      last: null,
      open_cards: [],
      decisions: [],
      rev: 0,
      created_at: now,
      updated_at: now,
    });
  }

  const turn = "turn_" + ulid(now);
  // A message while the agent is answering steers that turn rather than waiting for the next: the
  // machine is told, and shows it to the session at its next step (`steerChat`).
  let steering = false;
  const written = await writeChat(ctx, key, (chat) => {
    steering = turnLive(chat, Date.now());
    if ((chat.count || 0) >= MAX_MESSAGES) throw conflict(`this chat has ${MAX_MESSAGES} messages — start another`);
    const seq = (chat.count || 0) + 1;
    const set = { count: seq, last_user_seq: seq, last: { role: "user", text: clip(text || `📎 ${files.map((f) => f.name).join(", ")}`, 200) }, updated_at: now };
    return {
      set: steering ? set : { ...set, status: "queued", turn_id: turn, turn_at: now },
      ops: [
        putOp("chat_messages", ulid(now), { owner_uid: caller.uid, chat_id: key, role: "user", text, seq, at: now, ...(steering ? { steer: true } : {}), ...(files.length ? { files: files.map(fileView) } : {}) }),
        // The files join the chat with the message that carries them.
        ...files.map(({ key: id, ...f }) => putOp("chat_files", id, { ...stripMeta(f), chat_id: key })),
      ],
    };
  });
  if (!written) throw notFound(`chat '${key}' not found`);
  // A turn not yet claimed takes the message with the rest; a running one is told of it.
  if (!steering) await publishMachine(ctx, machine.machine_id, { t: "chat", chat_id: key });
  else if (written.status === "running") await publishMachine(ctx, machine.machine_id, { t: "chat_steer", chat_id: key });
  await publishUser(ctx, caller.uid, { t: "chat", chat_id: key, status: chatView(written).status });
  return { chat: chatView(written), steered: steering, machine_online: (await machinesPresent(ctx, [machine.machine_id])).get(machine.machine_id) ?? null };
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

/**
 * `POST /chats/approve` — `{ chat_id, card_id, approve }`. Decides a proposal: approved, it runs now as
 * the caller, through the same route the console would use, on the card's board only; declined, it
 * runs nothing. Either way the chat's next turn hears of it.
 */
export async function approveCard(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const chat = await ownChat(ctx, caller, body.chat_id);
  const cardId = str(body.card_id, "card_id", { required: true, max: 40 });
  if (typeof body.approve !== "boolean") throw badRequest("'approve' must be true or false");
  const message = await ctx.store.get("chat_messages", cardId);
  const card = message && message.chat_id === chat.key && message.owner_uid === caller.uid && message.role === "card" ? message.card : null;
  if (!card || card.kind !== "propose") throw notFound(`card '${cardId}' not found`);
  const spec = PROPOSALS[card.action];
  const now = Date.now();
  const decided = (state, extra = {}) => ({ ...stripMeta(message), card: { ...card, state, decided_at: now, decided_by: caller.name || "", ...extra } });
  // Taken off the open list under the row's guard: of two clicks, one decides, the other finds it gone.
  const taken = await writeChat(ctx, chat.key, (row) => {
    if (!(row.open_cards || []).includes(cardId)) return null;
    return {
      set: { open_cards: row.open_cards.filter((c) => c !== cardId), updated_at: now },
      ops: [putOp("chat_messages", cardId, decided(body.approve && spec ? "running" : "declined"))],
    };
  });
  if (!taken) throw conflict("this card was already decided");
  let outcome = { state: "declined" };
  if (body.approve && spec) {
    // As the caller, on the card's board alone — whatever else they may reach (identity.js `reach`).
    const asked = ctx.caller;
    ctx.caller = { ...caller, reach: new Set([card.project_id]) };
    try {
      const result = await spec.run(ctx, { ...card.args, project_id: card.project_id });
      outcome = { state: "approved", result: clip(JSON.stringify(result ?? {}), 600) };
    } catch (err) {
      if (!(err instanceof HttpError)) console.log("chat proposal failed:", card.action, err && err.stack);
      outcome = { state: "failed", error: err instanceof HttpError ? clip(err.message, 600) : "internal error" };
    } finally {
      ctx.caller = asked;
    }
    await ctx.store.putOne("chat_messages", cardId, decided(outcome.state, outcome.error ? { error: outcome.error } : {}));
  }
  const note = { card_id: cardId, summary: clip(message.text || "", 300), action: card.action, project_id: card.project_id, ...outcome };
  await writeChat(ctx, chat.key, (row) => ({ set: { decisions: [...(row.decisions || []), note].slice(-MAX_OPEN_CARDS) } }));
  await publishUser(ctx, caller.uid, { t: "chat", chat_id: chat.key, status: chatView(taken).status });
  return { card: { card_id: cardId, ...outcome } };
}

/**
 * `POST /chats/switch` — `{ chat_id, machine_id, option }`. The chat goes on with another agent, on this
 * machine or another. The conversation is the chat's own (its messages, here), so the new agent starts
 * a session of its own from them; the old machine lets go of the chat's folder.
 */
export async function switchChat(ctx, body) {
  const caller = requireHuman(ctx.caller);
  const chat = await ownChat(ctx, caller, body.chat_id);
  const machine = await machineById(ctx, str(body.machine_id, "machine_id", { required: true, max: 40 }));
  if (!machine) throw notFound("that machine was not found");
  const [reach, report] = await Promise.all([chatReach(ctx, caller.uid, machine), ctx.store.get("machine_readiness", machine.machine_id)]);
  if (machine.owner_uid !== caller.uid && !reach.size) throw notFound("that machine was not found");
  if (!openTo(machine, caller.uid)) throw forbidden(`${machine.name}: ${CLOSED}`);
  const facts = readinessFacts(report);
  if (!facts.chats) throw conflict(`${machine.name} runs a dutyboard that cannot chat yet — update it`);
  const option = body.option && typeof body.option === "object" ? { agent: str(body.option.agent, "option.agent", { required: true, max: 40 }), model: str(body.option.model, "option.model", { max: 120 }), effort: str(body.option.effort, "option.effort", { max: 40 }) } : null;
  if (!option || !chatOptions(machine, facts, caller.uid).some((o) => sameOption(o, option))) throw badRequest(`${machine.name} does not offer that agent for chats`);
  const now = Date.now();
  const moved = machine.machine_id !== chat.machine_id;
  const written = await writeChat(ctx, chat.key, (row) => {
    if (turnLive(row, now)) throw conflict("the agent is still answering — wait for it, or stop it");
    if (row.machine_id === machine.machine_id && sameOption(row.option, option)) return null;
    const seq = (row.count || 0) + 1;
    const text = `Switched to ${[option.agent, option.model, option.effort].filter(Boolean).join(" · ")} on ${machine.name}.`;
    return {
      set: {
        machine_id: machine.machine_id,
        machine_name: machine.name || "",
        machine_owner_uid: machine.owner_uid,
        machine_owner_name: machine.owner_name || "",
        option,
        session: "",
        status: "idle",
        turn_id: "",
        focus_board: reach.has(row.focus_board) ? row.focus_board : "",
        count: seq,
        updated_at: now,
      },
      ops: [putOp("chat_messages", ulid(now), { owner_uid: row.owner_uid, chat_id: chat.key, role: "note", text, seq, at: now })],
    };
  });
  if (written && moved) await publishMachine(ctx, chat.machine_id, { t: "chat_moved", chat_id: chat.key });
  await publishUser(ctx, caller.uid, { t: "chat", chat_id: chat.key, status: "idle" });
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
  // Its files are let go of: each object goes once nothing — a duty it was attached to — names it.
  for (;;) {
    const { rows } = await ctx.store.query("chat_files", {
      where: [{ field: "owner_uid", op: "=", value: caller.uid }, { field: "chat_id", op: "=", value: chat.key }],
      limit: 100,
    });
    if (!rows.length) break;
    await ctx.store.transaction([...rows.map((r) => deleteOp("chat_files", r.key)), ...releaseBlobOps(rows.map((r) => r.blob_id))]);
    if (rows.length < 100) break;
  }
  await ctx.store.delete(TRAILS, [chat.key]);
  await writeChat(ctx, chat.key, () => ({ remove: true }));
  // The machine stops a turn in flight and removes the chat's folder.
  await publishMachine(ctx, chat.machine_id, { t: "chat_deleted", chat_id: chat.key });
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

/**
 * `POST /machine/chats/known` — `{ chat_ids }`. Which of these chats are still on the calling machine:
 * it removes the folders of the rest — deleted, or moved to another machine, while it was off.
 */
export async function knownChats(ctx, body) {
  const caller = requireMachine(ctx.caller);
  if (!Array.isArray(body.chat_ids) || body.chat_ids.length > MAX_KNOWN) throw badRequest(`'chat_ids' is a list of at most ${MAX_KNOWN} chat ids`);
  const ids = [...new Set(body.chat_ids.map((id) => str(id, "chat_ids[]", { required: true, max: 40 })))];
  const rows = ids.length ? await ctx.store.getMany("chats", ids) : new Map();
  return { chat_ids: ids.filter((id) => rows.get(id)?.machine_id === caller.machineId) };
}
const MAX_KNOWN = 100;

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
  const refusal = caller.machineRow.owner_uid !== chat.owner_uid && !reach.size ? "you no longer share a board with this machine"
    : !openTo(caller.machineRow, chat.owner_uid) ? CLOSED : "";
  if (refusal) {
    // The turn ends here, and the chat says why: the person sees it rather than a turn that never comes.
    const now = Date.now();
    await writeChat(ctx, chat.key, (row) => {
      if (row.status !== "queued") return null;
      const seq = (row.count || 0) + 1;
      const text = `${caller.machineRow.name || "This machine"} did not answer: ${refusal}.`;
      return {
        set: { status: "idle", turn_id: "", count: seq, last: { role: "error", text: clip(text, 200) }, updated_at: now },
        ops: [putOp("chat_messages", ulid(now), { owner_uid: row.owner_uid, chat_id: chat.key, role: "error", text, seq, at: now })],
      };
    });
    await publishUser(ctx, chat.owner_uid, { t: "chat", chat_id: chat.key, status: "idle" });
    throw forbidden(refusal);
  }
  const now = Date.now();
  let decisions = [];
  let seen = null;
  const written = await writeChat(ctx, chat.key, (row) => {
    if (row.status !== "queued" || !turnLive(row, now)) throw conflict("this chat has no turn waiting");
    decisions = row.decisions || [];
    seen = row.seen_seq ?? null;
    // The person's decisions on cards since the last turn go to this one, once; so do their messages
    // the agent has not been shown (`seen_seq`), steering included.
    return { set: { status: "running", turn_at: now, stopping: false, turn_reach: [...reach.keys()], decisions: [], seen_seq: row.last_user_seq || row.count || 0, updated_at: now } };
  });
  if (!written) throw notFound(`chat '${chat.key}' not found`);
  const { rows } = await ctx.store.query("chat_messages", {
    where: [{ field: "owner_uid", op: "=", value: chat.owner_uid }, { field: "chat_id", op: "=", value: chat.key }],
    order: [{ field: "seq", dir: "desc" }],
    limit: HISTORY,
  });
  const recent = rows.reverse().map(messageView);
  const shown = written.seen_seq || 0;
  // A row from before `seen_seq`: what follows the agent's last answer is new.
  if (seen === null) seen = recent.findLast((m) => m.role === "agent" || m.role === "error")?.seq || 0;
  await publishUser(ctx, chat.owner_uid, { t: "chat", chat_id: chat.key, status: "running" });
  return {
    chat_id: chat.key,
    turn_id: written.turn_id,
    session: written.session || "",
    option: written.option,
    person: written.owner_name || "",
    own: written.machine_owner_uid === written.owner_uid,
    pending: await withFileUrls(ctx, recent.filter((m) => m.role === "user" && m.seq > seen && m.seq <= shown)),
    // A session starting here — a chat's first, or one switched to this agent — fetches the earlier files too.
    recent: written.session ? recent : await withFileUrls(ctx, recent),
    decisions,
    focus: reach.has(chat.focus_board) ? chat.focus_board : "",
    boards: [...reach.values()].sort((a, b) => Number(b.project_id === chat.focus_board) - Number(a.project_id === chat.focus_board)),
  };
}

/** `POST /machine/chat/activity` — `{ chat_id, turn_id, line }`. What the agent is doing, to the
 *  person's open tabs. Not stored: it is gone by the reply. */
export async function chatActivity(ctx, body) {
  const { chat } = await machineChat(ctx, body);
  if (!sameTurn(chat, body) || chat.status !== "running") return { ok: false };
  // The steps since the last call — or, from an older dutyboard, one line — added to the turn's trail
  // (`chat_trails`, which a tab opened mid-turn reads) and sent to the person's open tabs.
  const steps = body.steps != null ? trailSteps(body.steps) : [{ k: "tool", t: clip(str(body.line, "line", { max: 600 }), 280), at: Date.now() }];
  if (steps.length) {
    const trail = await ctx.store.get(TRAILS, chat.key);
    const kept = trail && trail.turn_id === chat.turn_id ? trail.steps || [] : [];
    const all = [...kept, ...steps];
    await ctx.store.putOne(TRAILS, chat.key, { owner_uid: chat.owner_uid, chat_id: chat.key, turn_id: chat.turn_id, steps: all.slice(-MAX_STEPS), dropped: (trail && trail.turn_id === chat.turn_id ? trail.dropped || 0 : 0) + Math.max(0, all.length - MAX_STEPS), updated_at: Date.now() });
    await publishUser(ctx, chat.owner_uid, { t: "chat_activity", chat_id: chat.key, turn_id: chat.turn_id, steps });
  }
  return { ok: true, stopping: !!chat.stopping, steer: (chat.last_user_seq || 0) > (chat.seen_seq || 0) };
}

// --- the live trail ---------------------------------------------------------------------------
//
// What the agent does before it answers — each tool it starts, what it writes between them, its
// thinking where the agent shows it — arrives as steps while the turn runs. They are kept on
// `chat_trails/<chat_id>` for the turn (the person's tabs read it there and hear each batch on their
// channel), then on the answer itself, where the console folds them away.

const TRAILS = "chat_trails";
const MAX_STEPS = 60;
const STEP_KINDS = new Set(["tool", "text", "thinking"]);

/** Steps as a machine sent them, checked and clipped: `{ k, t, at }`. */
function trailSteps(value) {
  if (!Array.isArray(value)) throw badRequest("'steps' must be a list");
  return value.slice(-MAX_STEPS).flatMap((step) => {
    if (!step || typeof step !== "object" || !STEP_KINDS.has(step.k) || typeof step.t !== "string" || !step.t.trim()) return [];
    return [{ k: step.k, t: clip(step.t.trim(), step.k === "tool" ? 300 : 2000), at: Number.isFinite(step.at) ? step.at : Date.now() }];
  });
}

/**
 * `POST /machine/chat/steer` — `{ chat_id, turn_id }`. The person's messages since the running turn
 * was last shown them, which it is now: what the session reads at its next step.
 */
export async function steerChat(ctx, body) {
  const { chat } = await machineChat(ctx, body);
  let from = 0;
  const written = await writeChat(ctx, chat.key, (row) => {
    if (!sameTurn(row, body) || row.status !== "running") throw conflict("this turn is no longer the chat's");
    from = row.seen_seq || 0;
    return (row.last_user_seq || 0) > from ? { set: { seen_seq: row.last_user_seq } } : null;
  });
  if (!written) return { messages: [] };
  const { rows } = await ctx.store.query("chat_messages", {
    where: [{ field: "owner_uid", op: "=", value: chat.owner_uid }, { field: "chat_id", op: "=", value: chat.key }],
    order: [{ field: "seq", dir: "desc" }],
    limit: HISTORY,
  });
  return { messages: await withFileUrls(ctx, rows.reverse().filter((m) => m.role === "user" && m.seq > from && m.seq <= written.seen_seq).map(messageView)) };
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
  const steps = body.steps != null ? trailSteps(body.steps) : [];
  // Files the agent shared this turn (`shareChatFile`) and finished uploading go on the answer.
  const ids = Array.isArray(body.file_ids) ? [...new Set(body.file_ids.map(String))].slice(0, MAX_FILES_PER_MESSAGE) : [];
  const found = ids.length ? await ctx.store.getMany("chat_files", ids) : new Map();
  const files = [];
  for (const id of ids) {
    const f = found.get(id);
    if (f && f.chat_id === chat.key && f.by_agent && f.turn_id === chat.turn_id && (await blobUrl(ctx, f.blob_id))) files.push(fileView({ ...f, key: id }));
  }
  const now = Date.now();
  let again = false;
  const written = await writeChat(ctx, chat.key, (row) => {
    if (!sameTurn(row, body) || row.status !== "running") throw conflict("this turn is no longer the chat's");
    const seq = (row.count || 0) + 1;
    // Steering the session never saw — sent after its last step — is answered by a turn of its own,
    // unless the person stopped this one.
    again = !row.stopping && (row.last_user_seq || 0) > (row.seen_seq || 0);
    const next = again ? { status: "queued", turn_id: "turn_" + ulid(now), turn_at: now } : { status: "idle", turn_id: "" };
    return {
      set: { ...next, stopping: false, turn_reach: [], ...(session ? { session } : {}), count: seq, last: { role: failed ? "error" : "agent", text: clip(text, 200) }, updated_at: now },
      ops: [
        putOp("chat_messages", ulid(now), { owner_uid: row.owner_uid, chat_id: chat.key, role: failed ? "error" : "agent", text, seq, at: now, ...(steps.length ? { steps } : {}), ...(files.length ? { files } : {}) }),
      ],
    };
  });
  if (!written) throw notFound(`chat '${chat.key}' not found`);
  await ctx.store.delete(TRAILS, [chat.key]); // its steps are on the answer now
  if (again) await publishMachine(ctx, chat.machine_id, { t: "chat", chat_id: chat.key });
  await publishUser(ctx, chat.owner_uid, { t: "chat", chat_id: chat.key, status: again ? "queued" : "idle" });
  return { ok: true, again };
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
