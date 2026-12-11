// Chats with agents (docs/design/chats.md): reading them from the datastore, the function's routes, and
// what a chat's row says about the turn in flight.

import { api, getDocs, query } from "./altengine.js";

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
export const startChat = (machineId, option, text, boardId = "") =>
  api("/chats/send", { machine_id: machineId, option, text, ...(boardId ? { board_id: boardId } : {}) });
export const sendChat = (chatId, text) => api("/chats/send", { chat_id: chatId, text });
export const stopChat = (chatId) => api("/chats/stop", { chat_id: chatId });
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
