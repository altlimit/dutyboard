// Reports waiting to be read, as every console surface reads them.
//
// A finished report duty leaves one `unread_reports` row per person, `<uid>:<report_id>`, holding ids
// only (functions/src/reports.js). A row counts only while its duty is a done report with the row's
// `report_id`, on a board made at the row's `board_at` that this person can open. So the console asks
// only about the boards it lists, by their `created_at`, and joins every row to its duty before showing
// it: rows of a board the person has left, of a deleted board, or of a finish that is over show nothing.
//
// docs/design/report-duties.md, "Console", has the reasoning.
import { computed, onUnmounted, ref, watch } from "vue";
import { aggregate, api, currentUser, getDocs, query } from "./altengine.js";

/** Pages one "Mark all read" takes before it stops; each page is 200 rows. */
const MARK_ALL_PAGES = 10;
/** Rows read past the shown limit, so a few left behind by a failed delete do not shorten the list. */
const SPARE_ROWS = 4;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Unread reports per board, from one grouped count: how many, and when the newest was finished.
 * A board id can be used again after its board is deleted, so it groups by when the board was made
 * as well. Sent with `mine()` in `where`, the reader's own rows, which is what the browser may read.
 */
export const UNREAD_COUNTS_REQUEST = {
  group: ["project_id", "board_at"],
  metrics: [
    { fn: "count", as: "n" },
    { fn: "max", field: "finished_at", as: "last" },
  ],
  limit: 500,
};

/** The filter on the reader's own rows; the index leads with it. */
export const mine = () => [{ field: "uid", op: "=", value: currentUser()?.uid || "" }];

/**
 * `{ [project_id]: { n, last } }` for the boards listed, from the grouped count. Each board keeps only
 * the group made under its own `created_at`: an older board of the same id adds nothing.
 */
export function unreadByBoard(groups, boards) {
  const madeAt = new Map(boards.map((b) => [b.project_id, b.created_at]));
  const out = {};
  for (const g of groups || []) {
    const id = g.group.project_id;
    // A board not listed has no `created_at`, so its groups are left out here too.
    if (g.group.board_at !== madeAt.get(id)) continue;
    out[id] = { n: Number(g.metrics.n) || 0, last: Number(g.metrics.last) || 0 };
  }
  return out;
}

/** Unread reports across the boards counted, the Dashboard's sum. */
export const unreadTotal = (unread) => Object.values(unread || {}).reduce((n, c) => n + c.n, 0);

/**
 * The newest `limit` unread reports on `boards`, as their duties with the row's `report_id` and
 * `finished_at`. Only boards whose count is above nought are asked, newest first: a board past the
 * first `limit` cannot hold one of the newest `limit`. Each is asked for its own rows, so rows that do
 * not count can never crowd out ones that do.
 *
 * A row whose duty came back as something other than that finish of a report was left by a failed
 * delete; it is marked read, best-effort, so the counts stop including it. A row whose duty did not come
 * back is only left out.
 */
export async function unreadReports({ limit, boards, unread }) {
  const asked = boards
    .filter((b) => unread[b.project_id]?.n > 0)
    .sort((a, b) => unread[b.project_id].last - unread[a.project_id].last)
    .slice(0, limit);
  return readUnread(asked, limit);
}

/**
 * One board's newest `limit` unread reports, for its Office's In tray: `board` is `{ project_id,
 * created_at }`, as `/board/open` answers it. One query and one read of their duties, with no count
 * first: the page shows one board, and asking it costs what counting it would.
 */
export const unreadOn = (board, limit) => readUnread([board], limit);

/**
 * How many unread reports one board has, for its own page: the grouped count of `UNREAD_COUNTS_REQUEST`
 * narrowed to the board and when it was made, so it answers with that board's group alone and is served
 * by the index the rows are read through.
 */
export async function unreadCountOn(board) {
  const res = await aggregate("unread_reports", {
    ...UNREAD_COUNTS_REQUEST,
    where: [...mine(), { field: "project_id", op: "=", value: board.project_id }, { field: "board_at", op: "=", value: board.created_at }],
  });
  return unreadByBoard(res.groups, [board])[board.project_id]?.n || 0;
}

/** The rows of the boards `asked`, newest first, each joined to its duty (see unreadReports). */
async function readUnread(asked, limit) {
  if (!asked.length) return [];
  const pages = await Promise.all(
    asked.map((b) =>
      query("unread_reports", {
        where: [...mine(), { field: "project_id", op: "=", value: b.project_id }, { field: "board_at", op: "=", value: b.created_at }],
        order: [{ field: "finished_at", dir: "desc" }],
        // The spare rows too, from each board: with one board (the In tray) they are the only place
        // a stand-in for a row left by a failed delete can come from.
        limit: limit + SPARE_ROWS,
      }),
    ),
  );
  const rows = pages
    .flatMap((res) => (res.documents || []).map((d) => d.data))
    .sort((a, b) => b.finished_at - a.finished_at)
    .slice(0, limit + SPARE_ROWS);
  if (!rows.length) return [];
  const res = await getDocs("duties", [...new Set(rows.map((r) => r.duty_id))]);
  const duties = new Map((res.documents || []).map((d) => [String(d.key), d.data]));
  const shown = [];
  const over = [];
  for (const row of rows) {
    const duty = duties.get(row.duty_id);
    if (!duty) continue;
    if (duty.status === "done" && duty.report === true && duty.report_id === row.report_id) {
      shown.push({ ...duty, key: row.duty_id, report_id: row.report_id, finished_at: row.finished_at });
    } else {
      over.push(row.report_id);
    }
  }
  if (over.length) forget(over).catch((err) => console.warn("clearing reports that are over:", err.message));
  return shown.slice(0, limit);
}

/** "removed in 3 days", for an unread report its board will remove on its own. */
export function removedIn(expiresAt, now = Date.now()) {
  const days = Math.ceil((expiresAt - now) / DAY_MS);
  if (days < 1) return "removed soon";
  return `removed in ${days} ${days === 1 ? "day" : "days"}`;
}

const forget = (reportIds) => api("/reports/read", { report_ids: reportIds });

/** Mark these finishes read for the signed-in person, and tell every list in the tab. */
export async function markRead(reportIds) {
  const res = await forget(reportIds);
  announceReportsRead({ reportIds });
  return res.removed || 0;
}

/**
 * Mark everything read, on one board or all of them. The function clears a page at a time and says
 * when there is `more`; a click takes at most MARK_ALL_PAGES of them. The lists are told even when a
 * later page fails, since the pages before it are gone; they are told that all of them are read only
 * once the function says none is left.
 */
export async function markAllRead(projectId) {
  let removed = 0;
  let more = true;
  try {
    for (let page = 0; page < MARK_ALL_PAGES && more; page++) {
      const res = await api("/reports/read", projectId ? { all: true, project_id: projectId } : { all: true });
      removed += res.removed || 0;
      more = !!res.more;
    }
  } finally {
    announceReportsRead(more ? undefined : { all: projectId || null });
  }
  return removed;
}

/**
 * Who in this tab shows unread reports. A read anywhere — the duty panel, a button — re-reads all of
 * them. The function's own live events do not cover it: a read is this person's alone, and the panel
 * that read it may already be closed (see announceDutyWrite in useDutyPanel.js).
 */
const listeners = new Set();

/** `read` says what was read, when that is known: `{ reportIds }`, or `{ all }` — a board's id, or null for every board. */
function announceReportsRead(read) {
  for (const listener of listeners) listener(read);
}

/**
 * For a page that lists unread reports: hear of every read in the tab while the page is mounted.
 * `changed` gets what was read (see announceReportsRead), to take it off at once while it reads again.
 */
export function useReportsRead({ changed }) {
  const listener = (read) => changed(read);
  listeners.add(listener);
  onUnmounted(() => listeners.delete(listener));
}

const ALL = "all";

/**
 * The counts `unread` (`unreadByBoard`'s), less the reports read in this tab since they were counted:
 * a count is read again after a read, and until it lands the badge would still count what the list no
 * longer shows. A single report's board is found in `reports`, the list the page shows; one read that
 * is not on it waits for the recount. A new count replaces all of it.
 */
export function useUnreadAfterReads(unread, reports) {
  // project_id → Set of report ids read here, or ALL; "*" is every board.
  const gone = ref({});
  watch(unread, () => (gone.value = {}));

  function heard(read) {
    if (!read) return;
    if (read.all !== undefined) {
      gone.value = read.all ? { ...gone.value, [read.all]: ALL } : { "*": ALL };
      return;
    }
    const next = { ...gone.value };
    for (const id of read.reportIds || []) {
      const r = (reports.value || []).find((x) => x.report_id === id);
      if (!r || next[r.project_id] === ALL) continue;
      next[r.project_id] = new Set(next[r.project_id]).add(id);
    }
    gone.value = next;
  }

  const counted = computed(() => {
    if (!unread.value) return unread.value;
    const g = gone.value;
    const out = {};
    for (const [id, c] of Object.entries(unread.value)) {
      const read = g["*"] || g[id];
      out[id] = { ...c, n: read === ALL ? 0 : Math.max(0, c.n - (read ? read.size : 0)) };
    }
    return out;
  });
  return { counted, heard };
}
