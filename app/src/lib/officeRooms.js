import { ago } from "./duties.js";
import { plain } from "./markdown.js";

export function officeRoomRow(duty, { note = "", noteTone = "", board = null } = {}) {
  return { key: duty.key, projectId: duty.project_id, dutyId: duty.key, title: duty.title, note, noteTone, board };
}

export function outcomeNote(duty) {
  return [ago(duty.finished_at || duty.updated_at), plain(duty.outcome_summary)].filter(Boolean).join(" · ");
}
