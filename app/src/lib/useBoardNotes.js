// A board's notes, read, linked, deleted and added — shared by the Notes page and the notes panel
// in the office, so both draw the same cards from the same reads.
import { onUnmounted, ref, toValue, watch } from "vue";
import { api, putSigned } from "./altengine.js";
import { pastedFiles } from "./paste.js";
import { announceDutyWrite, useDutyWrites } from "./useDutyPanel.js";
import { toastError, toastOk } from "./toast.js";

const noteListeners = new Set();

/**
 * A note was added to a board. Its own live event is this tab's echo and is ignored, and the form that
 * saved it may be closed by the time it lands, so every list of that board that is open hears of it here.
 * Resolves once each of those lists has read the board again.
 */
export function announceNotesWrite(projectId) {
  return Promise.all([...noteListeners].map((listener) => listener(projectId)));
}

/**
 * The board's notes. `canApply` lets a page hold a read back while it has notes in its hands (a card
 * being dragged), so the read cannot pull one from under the pointer.
 *
 * Only the newest read counts: a read taken before a write that lands after it would bring a
 * deleted note back. For the same reason a page that writes a note's fields itself (moving one) calls
 * `wrote()` once the write is done, and no read started before then is applied to the notes.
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
  let staleUpTo = 0;
  let newest = null;

  /** Read the board's notes. Resolves once they are on screen — this read's, or a later one's that overtook it. */
  function load() {
    newest = read();
    return newest;
  }
  const wrote = () => (staleUpTo = reads);

  async function read() {
    const board = generation;
    const seq = ++reads;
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
      if (board !== generation) return;
      if (seq !== reads) return newest;
      if (canApply() && seq > staleUpTo) notes.value = rows;
      review.value = latest;
      loaded.value = true;
      readError.value = "";
    } catch (err) {
      if (board === generation && seq === reads) readError.value = err.message;
    } finally {
      if (board === generation && seq === reads) loading.value = false;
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
  const heard = (id) => (id === toValue(projectId) ? load() : undefined);
  noteListeners.add(heard);
  onUnmounted(() => { generation++; noteListeners.delete(heard); });
  useDutyWrites({
    changed: load,
    // Gone at once, and read again to settle anything else the delete moved.
    deleted(id) {
      notes.value = notes.value.filter((n) => n.id !== id);
      load();
    },
  });

  async function clearLink(note) {
    if (clearing.value.has(note.id)) return;
    const board = generation;
    clearing.value.add(note.id);
    try {
      await api("/note/clear", { note_id: note.id });
      if (board === generation) await load();
    } catch (err) {
      // The toast, not the top of the list, which may be far from the card.
      if (board === generation) toastError(`Could not clear the link of "${note.title}": ${err.message}`);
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
    try {
      await api("/duty/delete", { duty_id: note.id });
      // Every list drops it on hearing this, and reads again, which also discards any read begun before.
      announceDutyWrite("deleted", note.id);
      toastOk("Note deleted.");
      return true;
    } catch (err) {
      if (board === generation) toastError(`Could not delete "${note.title}": ${err.message}`);
      return false;
    } finally {
      removing.value.delete(note.id);
    }
  }

  return { notes, review, loading, loaded, readError, error, clearing, removing, load, wrote, reset, clearLink, remove };
}

/**
 * Keeps keyboard focus on a usable control when the card holding it changes under it: deleted from
 * another tab or from the note's own panel, or its Clear link gone once cleared. The browser drops
 * focus to the page then, which in a modal panel is outside it. `watched` is what to look again at
 * when it changes; `fallback` is where focus goes when no card is left.
 *
 * Bind the returned handlers to the element around the cards.
 */
export function useNoteFocus(root, fallback, watched) {
  let held = null;
  const cardsOf = () => [...(toValue(root)?.querySelectorAll(".sticky") ?? [])];

  function focusin(event) {
    const card = event.target.closest(".sticky");
    held = { el: event.target, id: card?.dataset.noteId ?? null, index: card ? cardsOf().indexOf(card) : -1 };
  }
  /** Focus that went to another control, or was clicked away, is not ours to bring back. */
  function focusout(event) {
    const target = event.target;
    if (event.relatedTarget) {
      if (!toValue(root)?.contains(event.relatedTarget)) held = null;
      return;
    }
    setTimeout(() => { if (held?.el === target && target.isConnected) held = null; });
  }

  watch(watched, () => {
    if (!held || (document.activeElement && document.activeElement !== document.body)) return;
    const cards = cardsOf();
    const same = held.id && cards.find((card) => card.dataset.noteId === held.id);
    const next = held.el.isConnected && !held.el.matches(":disabled")
      ? held.el
      : (same || cards[Math.min(Math.max(held.index, 0), cards.length - 1)])?.querySelector("h2 a");
    (next || toValue(fallback))?.focus({ preventScroll: true });
  }, { flush: "post" });

  return { focusin, focusout };
}

/** The form that adds a note: its draft, its files, and the two requests that save it. */
export function useNoteComposer(projectId) {
  const title = ref("");
  const brief = ref("");
  const files = ref([]);
  const upload = ref("");
  const saving = ref(false);
  const error = ref("");
  /** The note is saved, but some of its files are not. */
  const warning = ref("");

  function reset() {
    title.value = brief.value = error.value = warning.value = upload.value = "";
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
   * Saves the note, then each file against it, then waits for the board's open lists to read it, so a
   * form closed on `true` closes onto a list that has the note. True once the note exists, with `warning`
   * naming any file that failed to upload; false when it was not saved, the draft kept and `error`
   * saying why. Either way the toast says so too: the form may have been closed while it saved.
   */
  async function save() {
    if (saving.value) return false;
    saving.value = true;
    error.value = warning.value = "";
    const id = toValue(projectId);
    try {
      const res = await api("/note/create", { project_id: id, title: title.value, brief: brief.value, expect_files: files.value.length });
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
      await announceNotesWrite(id);
      reset();
      if (failed.length) {
        warning.value = `Note saved, but some files failed. Open the note to retry: ${failed.join("; ")}`;
        toastError(warning.value);
      } else {
        toastOk("Note saved.");
      }
      return true;
    } catch (err) {
      error.value = err.message;
      toastError(`Your note was not saved: ${err.message}`);
      return false;
    } finally {
      saving.value = false;
      upload.value = "";
    }
  }

  return { title, brief, files, upload, saving, error, warning, reset, pick, paste, save };
}
