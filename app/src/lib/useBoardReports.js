// One board's unread reports for the page that shows them: the Board's drawer and the Office's In tray.
//
// The list and the count are read together and again on every read in the tab (`useReportsRead`), and
// by the page whenever a duty moves. An answer that was asked for before a newer read, or before a
// "Mark all read", never replaces what that read showed.
import { computed, ref } from "vue";
import { markAllRead, unreadCountOn, unreadOn, useReportsRead } from "./reports.js";

/** `board` is a ref to the row `/board/open` answers, or null until it has. */
export function useBoardReports(board, { limit }) {
  /** Newest first; null until the first read answers, so a page never shows "none" for "not read yet". */
  const reports = ref(null);
  const count = ref(null);
  const error = ref("");
  const markingAll = ref(false);
  const markAllError = ref("");
  /** The count, never below what the list holds: a count that failed or raced a finish must not say
   *  there is less to read than the page is showing. */
  const total = computed(() => Math.max(count.value ?? 0, reports.value?.length ?? 0));
  let read = 0;
  /** Counts the page's resets, so a "Mark all read" asked of one board never lands on the next. */
  let epoch = 0;

  /** Never throws: a failed read keeps what was shown, and the page says why through `error`. */
  async function load() {
    const b = board.value;
    if (!b) return;
    const mine = ++read;
    const asked = { project_id: b.project_id, created_at: b.created_at };
    const [list, counted] = await Promise.allSettled([unreadOn(asked, limit), unreadCountOn(asked)]);
    if (mine !== read) return;
    if (list.status === "fulfilled") {
      reports.value = list.value;
      error.value = "";
    } else {
      error.value = list.reason.message;
    }
    if (counted.status === "fulfilled") count.value = counted.value;
    // A count that failed beside a list that did not is out of date: the list is what is known now.
    else if (list.status === "fulfilled") count.value = null;
  }
  /** A report read in this tab comes off the list and the count at once; the read it starts brings what
   *  is true. "Mark all read" empties them in `readAll`, which knows whether the board is still this one. */
  function heard(read) {
    if (!read?.reportIds) return;
    const ids = new Set(read.reportIds);
    const kept = (reports.value || []).filter((r) => !ids.has(r.report_id));
    const gone = (reports.value?.length ?? 0) - kept.length;
    if (!gone) return;
    reports.value = kept;
    if (count.value !== null) count.value = Math.max(0, count.value - gone);
  }
  useReportsRead({
    changed(read) {
      heard(read);
      return load();
    },
  });

  /** For a page whose board changed or went away: answers still on their way are dropped. */
  function reset() {
    read++;
    epoch++;
    markingAll.value = false;
    reports.value = null;
    count.value = null;
    error.value = "";
    markAllError.value = "";
  }

  async function readAll() {
    if (markingAll.value || !board.value) return false;
    const asked = epoch;
    markingAll.value = true;
    markAllError.value = "";
    try {
      await markAllRead(board.value.project_id);
      if (asked !== epoch) return false;
      // The read the announcement started is newer than any asked for before the write, so what it
      // brings is true; until it answers the list is empty, since the page just emptied it.
      reports.value = [];
      count.value = 0;
      return true;
    } catch (err) {
      if (asked === epoch) markAllError.value = `Could not mark them all read: ${err.message}`;
      return false;
    } finally {
      if (asked === epoch) markingAll.value = false;
    }
  }

  return { reports, count, total, error, markingAll, markAllError, load, reset, readAll };
}
