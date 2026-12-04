// Unread reports: which finished report duties a person has not opened yet.
//
// A report is a duty whose whole output is its outcome (`duties.report`). Each time one reaches `done`
// that finish gets an id of its own, `duties.report_id`, and waits, unread, for everyone who can see its
// board, until that person opens it:
//
//   unread_reports   key "<uid>:<report_id>"   { uid, project_id, board_at, duty_id, report_id, finished_at }
//
// Ids only. A browser reads its own rows (backend/access.json) and then the duty itself through the
// `duties` rule. A row counts only while its duty is a done report with the row's `report_id`, on a
// board made at `board_at`: a row left behind by a failed delete, a removed member or a deleted board
// fails that test and shows nothing.
//
// Two rules make every ordering of every write here safe without a lock:
//
//   1. A row never changes. Everything in it is fixed at the finish its key names, and it is put once,
//      by the request that committed that finish.
//   2. A row is deleted only for a reason that stays true: its reader read it; its finish is over (the
//      duty's `report_id` is another, or the duty is gone), and a `report_id` never comes back; or it is
//      UNREAD_KEPT_MS old. Every delete names exact keys of rows that met the reason.
//
// So nothing is deleted when a member leaves a board or a board is deleted: a person can be added again
// and a board's id used again. Those rows fail the test above and go with age.
//
// Everything here runs after the write that moved the duty, and cannot fail it.
// docs/design/report-duties.md has the reasoning, and the orderings it was checked against.

import { badRequest, str } from "./http.js";
import { requireHuman, resolveProject } from "./identity.js";
import { affordable, canAfford } from "./budget.js";
import { ulid } from "./ids.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a report nobody opened stays unread. The same age as the finishes the boards page keeps. */
export const UNREAD_KEPT_MS = 90 * DAY_MS;

/** Ids one `/reports/read` may name. */
const MAX_READ_IDS = 50;
/** Rows one "mark all read", or one run of the clock's sweep, takes. */
const UNREAD_PAGE = 200;
/** One duty's rows read at once: a finish's 26, with room for those a failed delete left of earlier ones. */
const ROWS_PER_DUTY = 60;
/** What filing one finish costs at the most: the board, its people, the put, the duty again, and a delete. */
const FILE_CALLS = 5;

const unreadKey = (uid, reportId) => `${uid}:${reportId}`;
const isReport = (duty) => duty.status === "done" && duty.report === true;

/**
 * The `report_id` a duty row carries after a write that took it from `before` to `after`: a new one
 * when a report has just reached `done`, the one it had while it stays a done report, and none once it
 * is not one. Turning `report` on for a duty already done mints nothing: it is unread for nobody.
 */
export function reportIdFor(before, after, now) {
  if (!isReport(after)) return null;
  if (before.status === "done") return before.report === true ? before.report_id ?? null : null;
  return ulid(now);
}

/** Everyone who can see `project`: its owner and its members. One query. */
export async function boardPeople(ctx, project) {
  const uids = new Set([project.owner_uid]);
  const { rows } = await ctx.store.query("memberships", {
    where: [{ field: "project_id", op: "=", value: project.key }],
    limit: 50,
  });
  for (const r of rows) {
    if (r.uid) uids.add(r.uid);
  }
  return uids;
}

/** A duty's unread rows, of any finish. One query. */
async function unreadRowsOf(ctx, dutyKey) {
  const { rows } = await ctx.store.query("unread_reports", {
    where: [{ field: "duty_id", op: "=", value: dutyKey }],
    limit: ROWS_PER_DUTY,
  });
  return rows;
}

/**
 * A report was finished, as `reportId`: unread for everyone on its board but `except`, the person who
 * marked it done themselves. Answers the uids it is unread for. Never throws.
 *
 * The rows are put once and never again: a second put could land after someone read the report, and
 * make it unread for them once more. And this put can land late, after a reopen, an edit or a removal
 * that ended the finish has already looked for rows to clear. So the duty is read again after the put:
 * whatever ends a finish writes the duty and then queries its rows, and this puts its rows and then
 * reads the duty, so one of the two always sees the other. A filing that finds its finish over takes
 * back the keys it put, which are of that finish alone.
 */
export async function fileUnread(ctx, project, duty, { reportId, except = null, now = Date.now() }) {
  try {
    if (!canAfford(ctx, FILE_CALLS)) {
      console.log(`unread rows for ${duty.key} skipped: the run has no calls left`);
      return [];
    }
    const [board, people] = await Promise.all([ctx.store.get("projects", project.key), boardPeople(ctx, project)]);
    if (!board || board.removing) return [];
    if (except) people.delete(except);
    const uids = [...people];
    if (!uids.length) return [];
    const keys = uids.map((uid) => unreadKey(uid, reportId));
    await ctx.store.put("unread_reports", uids.map((uid, n) => ({
      key: keys[n],
      data: { uid, project_id: project.key, board_at: board.created_at ?? null, duty_id: duty.key, report_id: reportId, finished_at: now },
    })));
    const current = await ctx.store.get("duties", duty.key);
    if (current && isReport(current) && current.report_id === reportId) return uids;
    await ctx.store.delete("unread_reports", keys);
  } catch (err) {
    console.log("filing unread rows failed (ignored):", err && err.message);
  }
  return [];
}

/**
 * A finish is over: the report left `done`, or stopped being a report. `duty` is the row as it was read
 * before the write that ended it. The rows of that finish go, and no others. Never throws.
 */
export async function clearUnread(ctx, duty) {
  if (!duty.report_id) return 0;
  try {
    if (!canAfford(ctx, 2)) return 0;
    const keys = (await unreadRowsOf(ctx, duty.key)).filter((r) => r.report_id === duty.report_id).map((r) => r.key);
    if (!keys.length) return 0;
    return await ctx.store.delete("unread_reports", keys);
  } catch (err) {
    console.log("clearing unread rows failed (ignored):", err && err.message);
    return 0;
  }
}

/** A report's duty row is gone, and with it every finish it had: all its rows go. Never throws. */
export async function removeUnread(ctx, duty) {
  if (duty.report !== true) return 0;
  try {
    const keys = (await unreadRowsOf(ctx, duty.key)).map((r) => r.key);
    if (!keys.length) return 0;
    return await ctx.store.delete("unread_reports", keys);
  } catch (err) {
    console.log("removing unread rows failed (ignored):", err && err.message);
    return 0;
  }
}

/**
 * Forget rows for reports nobody opened in UNREAD_KEPT_MS, and with them what removed members and deleted
 * boards left. Answers how many went. A row's `finished_at` never changes, so one read as old is old.
 */
export async function sweepStaleUnread(ctx, now = Date.now(), limit = UNREAD_PAGE) {
  // A query and a delete.
  if (!affordable(ctx, 2, 1)) return 0;
  const { rows } = await ctx.store.query("unread_reports", {
    where: [{ field: "finished_at", op: "<", value: now - UNREAD_KEPT_MS }],
    keys_only: true,
    limit,
  });
  if (!rows.length) return 0;
  return await ctx.store.delete("unread_reports", rows.map((r) => r.key));
}

/**
 * `POST /reports/read` — `{ report_ids: [...] }`, or `{ all: true, project_id? }`. The caller has read
 * these reports.
 *
 * By id no board is read, on purpose: each key starts with the caller's own uid, so nothing but the
 * caller's rows can be named, and someone who has left a board can still clear theirs. An id names one
 * finish, so reading it never clears a later finish of the same duty. `all` takes a page of the
 * caller's rows, of one board id when `project_id` names it, and says whether there are `more`.
 * `removed` is what the datastore deleted, so of two requests for the same rows only one counts them.
 */
export async function readReports(ctx, body) {
  const caller = requireHuman(ctx.caller);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("send report_ids, or all: true");
  const byIds = body.report_ids != null;
  if (byIds === (body.all === true)) throw badRequest("send report_ids, or all: true");

  if (byIds) {
    const ids = body.report_ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_READ_IDS) {
      throw badRequest(`'report_ids' must be a list of 1 to ${MAX_READ_IDS} report ids`);
    }
    const keys = new Set(ids.map((id, i) => unreadKey(caller.uid, str(id, `report_ids[${i}]`, { required: true, max: 64 }))));
    return { ok: true, removed: await ctx.store.delete("unread_reports", [...keys]) };
  }

  const where = [{ field: "uid", op: "=", value: caller.uid }];
  if (body.project_id != null) {
    const projectId = str(body.project_id, "project_id", { required: true, max: 64 });
    const project = await resolveProject(caller, projectId, ctx.store);
    where.push({ field: "project_id", op: "=", value: project.key });
  }
  const { rows } = await ctx.store.query("unread_reports", { where, keys_only: true, limit: UNREAD_PAGE });
  const removed = rows.length ? await ctx.store.delete("unread_reports", rows.map((r) => r.key)) : 0;
  return { ok: true, removed, more: rows.length === UNREAD_PAGE };
}
