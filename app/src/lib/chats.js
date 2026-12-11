// Chats with agents (docs/design/chats.md): reading them from the datastore, the function's routes, and
// what a chat's row says about the turn in flight.

import { api, getDocs, putSigned, query } from "./altengine.js";

const flat = (doc) => ({ ...doc.data, key: String(doc.key) });

/** As functions/src/chats.js TURN_MS: a turn its machine has not answered in this long no longer counts. */
export const TURN_MS = 40 * 60_000;
export const MESSAGES_PAGE = 100;

/** The chat's state now: "idle", "queued" or "running", or "lapsed" for a turn nobody answered. */
export function chatState(chat, now = Date.now()) {
  const inFlight = chat.status === "queued" || chat.status === "running";
  if (!inFlight) return "idle";
  return now - (chat.turn_at || 0) < TURN_MS ? chat.status : "lapsed";
}

export const optionLabel = (o) => [o.agent, o.model, o.effort].filter(Boolean).join(" · ");

/** Your chats, most recent first. */
export async function listChats() {
  const res = await query("chats", { order: [{ field: "updated_at", dir: "desc" }], limit: 100 });
  return (res.documents || []).map(flat);
}

/** One of your chats, or null. */
export async function getChat(id) {
  const res = await getDocs("chats", [id]);
  return (res.documents || []).map(flat)[0] || null;
}

/** A page of a chat's messages, newest first; `cursor` for the page before. */
export async function chatMessages(chatId, cursor) {
  const res = await query("chat_messages", {
    where: [{ field: "chat_id", op: "=", value: chatId }],
    order: [{ field: "seq", dir: "desc" }],
    limit: MESSAGES_PAGE,
    ...(cursor ? { cursor } : {}),
  });
  const rows = (res.documents || []).map(flat);
  return { rows, cursor: rows.length === MESSAGES_PAGE ? res.cursor || null : null };
}

export const chatAgents = () => api("/chats/agents");
export const startChat = (machineId, option, text, boardId = "", fileIds = []) =>
  api("/chats/send", { machine_id: machineId, option, text, ...(boardId ? { board_id: boardId } : {}), ...(fileIds.length ? { file_ids: fileIds } : {}) });
export const sendChat = (chatId, text, fileIds = []) => api("/chats/send", { chat_id: chatId, text, ...(fileIds.length ? { file_ids: fileIds } : {}) });
export const stopChat = (chatId) => api("/chats/stop", { chat_id: chatId });
export const switchChat = (chatId, machineId, option) => api("/chats/switch", { chat_id: chatId, machine_id: machineId, option });
export const renameChat = (chatId, title) => api("/chats/rename", { chat_id: chatId, title });
export const deleteChat = (chatId) => api("/chats/delete", { chat_id: chatId });
export const approveCard = (chatId, cardId, approve) => api("/chats/approve", { chat_id: chatId, card_id: cardId, approve });

/** What a proposal card asks for, in words. */
export const ACTION_LABELS = {
  duty_cancel: "Cancel a duty",
  duty_reopen: "Reopen a duty",
  duty_update: "Edit a duty",
  duty_delete: "Delete a duty",
  schedule_create: "Add a recurring duty",
  schedule_update: "Change a recurring duty",
  schedule_delete: "Delete a recurring duty",
  memory_write: "Rewrite the board's memory",
};

/** The duties a page of messages shows cards for, by id. */
export const cardDuty = (m) => (m.role === "card" && m.card ? m.card.duty_id || (m.card.args && m.card.args.duty_id) || "" : "");
export const cardDutyIds = (messages) => [...new Set(messages.map(cardDuty).filter(Boolean))];

/** Upload a file for the next message: reserve it, then PUT the bytes straight to storage. Answers its id. */
export async function uploadChatFile(file, chatId, onProgress) {
  const res = await api("/chats/attach", {
    name: file.name,
    content_type: file.type || "application/octet-stream",
    size: file.size,
    ...(chatId ? { chat_id: chatId } : {}),
  });
  await putSigned(res.upload_url, res.required_headers, file, onProgress);
  return res.file_id;
}
export const chatFileUrl = (fileId) => api("/chats/file", { file_id: fileId });
export const removeChatFile = (fileId) => api("/chats/file/remove", { file_id: fileId });
export const attachFileToDuty = (chatId, fileId, dutyId) => api("/chats/file/attach", { chat_id: chatId, file_id: fileId, duty_id: dutyId });

/** A pasted screenshot has no name of its own: give it one. */
export function namedFile(file, n = 0) {
  if (file.name && file.name !== "image.png") return file;
  const ext = (file.type.split("/")[1] || "bin").replace(/[^a-z0-9]/gi, "");
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
  return new File([file], `pasted-${stamp}${n ? `-${n}` : ""}.${ext}`, { type: file.type });
}

export const fileSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
