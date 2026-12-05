// A board's notes, read, linked, deleted and added — shared by the Notes page and the notes panel
// in the office, so both draw the same cards from the same reads.
import { nextTick, onUnmounted, ref, toValue } from "vue";
import { api, putSigned } from "./altengine.js";
import { pastedFiles } from "./paste.js";
import { announceDutyWrite } from "./useDutyPanel.js";

/**
 * The board's notes. `canApply` lets a page hold a read back while it has notes in its hands (a card
 * being dragged), so the read cannot pull one from under the pointer.
 *
 * Only the newest read counts: a read taken before a write that lands after it would bring a
 * deleted note back.
 */
export function useBoardNotes(projectId, { canApply = () => true } = {}) {
  const notes = ref([]);
  const review = ref(null);
  const loading = ref(true);
  /** Whether a read has succeeded, so an empty list is known to be empty and not just unread. */
  const loaded = ref(false);
  const readError = ref("");
  const error = ref("");
  const clearing = ref(new Set());
  const removing = ref(new Set());
  let generation = 0;
  let reads = 0;

  async function load() {
    const board = generation;
    const read = ++reads;
    const id = toValue(projectId);
    try {
      const rows = [];
      let cursor, latest;
      do {
        const res = await api("/note/list", { project_id: id, cursor });
        rows.push(...res.notes);
        cursor = res.cursor;
        latest = res.review;
      } while (cursor);
      if (board !== generation || read !== reads) return;
      if (canApply()) notes.value = rows;
      review.value = latest;
      loaded.value = true;
      readError.value = "";
    } catch (err) {
      if (board === generation && read === reads) readError.value = err.message;
    } finally {
      if (board === generation && read === reads) loading.value = false;
    }
  }

  /** Forget everything read: the board changed, or the page is leaving. Reads still in flight are dropped. */
  function reset() {
    generation++;
    notes.value = [];
    review.value = null;
    loading.value = true;
    loaded.value = false;
    readError.value = error.value = "";
    clearing.value = new Set();
    removing.value = new Set();
  }
  onUnmounted(() => generation++);

  async function clearLink(note) {
    const board = generation;
    clearing.value.add(note.id);
    error.value = "";
    try {
      await api("/note/clear", { note_id: note.id });
      if (board === generation) await load();
    } catch (err) {
      if (board === generation) error.value = err.message;
    } finally {
      clearing.value.delete(note.id);
    }
  }

  /** Deleting is the board owner's alone (the function refuses anyone else). Resolves once it is gone. */
  async function remove(note) {
    if (removing.value.has(note.id)) return false;
    if (!confirm(`Delete "${note.title}" and its thread? This cannot be undone.`)) return false;
    const board = generation;
    removing.value.add(note.id);
    error.value = "";
    try {
      await api("/duty/delete", { duty_id: note.id });
      if (board === generation) notes.value = notes.value.filter((n) => n.id !== note.id);
      // Pages draw this list again on hearing it, which also drops any read begun before the delete.
      announceDutyWrite("deleted", note.id);
      return true;
    } catch (err) {
      if (board === generation) error.value = `Could not delete "${note.title}": ${err.message}`;
      return false;
    } finally {
      removing.value.delete(note.id);
    }
  }

  return { notes, review, loading, loaded, readError, error, clearing, removing, load, reset, clearLink, remove };
}

/**
 * Focus for a page that just lost a note card: if the card held it, it falls to the page, so move it
 * to the first card left, or to `fallback` when there are none.
 */
export async function keepFocus(container, fallback) {
  await nextTick();
  if (document.activeElement && document.activeElement !== document.body) return;
  (toValue(container)?.querySelector(".sticky h2 a") || toValue(fallback))?.focus({ preventScroll: true });
}

/** The form that adds a note: its draft, its files, and the two requests that save it. */
export function useNoteComposer(projectId) {
  const title = ref("");
  const brief = ref("");
  const files = ref([]);
  const upload = ref("");
  const saving = ref(false);
  const error = ref("");

  function reset() {
    title.value = brief.value = error.value = upload.value = "";
    files.value = [];
  }
  function pick(event) {
    files.value.push(...event.target.files);
    event.target.value = "";
  }
  function paste(event) {
    if (!saving.value) files.value.push(...pastedFiles(event));
  }

  /**
   * Saves the note, then each file against it. Answers `{ warning }` once the note exists (the warning
   * names files that failed to upload), or null when it was not saved: the draft is kept and `error` says why.
   */
  async function save() {
    if (saving.value) return null;
    saving.value = true;
    error.value = "";
    try {
      const res = await api("/note/create", { project_id: toValue(projectId), title: title.value, brief: brief.value, expect_files: files.value.length });
      const failed = [];
      for (const file of files.value) {
        upload.value = file.name;
        try {
          const minted = await api("/duty/attach", { duty_id: res.duty_id, name: file.name, size: file.size, content_type: file.type || "application/octet-stream" });
          await putSigned(minted.upload_url, minted.required_headers, file);
        } catch (err) {
          failed.push(`${file.name}: ${err.message}`);
        }
      }
      reset();
      return { warning: failed.length ? `Note saved, but some files failed. Open the note to retry: ${failed.join("; ")}` : "" };
    } catch (err) {
      error.value = err.message;
      return null;
    } finally {
      saving.value = false;
      upload.value = "";
    }
  }

  return { title, brief, files, upload, saving, error, reset, pick, paste, save };
}
