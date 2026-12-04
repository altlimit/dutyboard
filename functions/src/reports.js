// Unread reports: which finished report duties a person has not opened yet.
//
// A report is a duty whose whole output is its outcome (`duties.report`). When one is done it waits,
// unread, for everyone who can see its board, until that person opens it:
//
//   unread_reports   key "<uid>:<duty_id>"   { uid, project_id, duty_id, finished_at, created_at }
//
// Ids only. A browser reads its own rows (backend/access.json) and then the duty itself through the
// `duties` rule, so a row left behind for someone who has left the board shows them nothing.
//
// A duty's rows are written and cleared in the transaction that moves the duty, under the duty's own
// revision (duty-write.js): a finish files them, and a reopen, or an edit that takes the duty out of
// done or turns its flag off, clears them. So of a finish and a reopen that overlap, the rows are those
// of whichever the duty row says happened last, and a write that read the duty before another moved it
// is refused whole. What is read to build those operations (who is on the board, which rows exist) is
// read before the transaction and may fail without failing it: the duty then moves and its rows stay as
// they were, and a row that stays behind is inert: the console shows one only while its duty is a done
// report, and the clock forgets it after UNREAD_KEPT_MS.
//
// Rows of a duty that no longer exists cannot be written again (a duty's id is never reused), so they are
// deleted as they are found.

import { badRequest, str } from "./http.js";
import { requireHuman, resolveProject } from "./identity.js";
import { affordable, canAfford } from "./budget.js";
import { deleteOp, putOp } from "./store.js";
import { putDuty, writeDutyOps } from "./duty-write.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a report nobody opened stays unread. The same age as the finishes the boards page keeps. */
export const UNREAD_KEPT_MS = 90 * DAY_MS;

/** Ids one `/reports/read` may name. */
const MAX_READ_IDS = 50;
/** Rows one page of a sweep, or one "mark all read", takes. */
const UNREAD_PAGE = 200;
/** One report's rows read at once: the owner and every member (26), with room for people who left since. */
const ROWS_PER_REPORT = 60;
const STALE_SWEPT_PER_TICK = 100;
/**
 * The most one run of the stale sweep costs: the old rows, their duties, a delete for those whose duty is
 * gone, the rows again, the index behind the duties' revisions on a cold start, a transaction, and the
 * duties read once more when it is refused.
 */
const STALE_SWEEP_CALLS = 7;
/** Boards deleted with more unread rows than their request could delete, waiting for the clock. */
export const UNREAD_SWEEPS = "unread_sweeps";
/** Pages of a deleted board's rows one request, or one run of the clock, deletes. */
const BOARD_PAGES_PER_RUN = 20;
const BOARDS_SWEPT_PER_RUN = 5;

const unreadKey = (uid, dutyKey) => `${uid}:${dutyKey}`;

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

/** The rows that say a report is unread, as they are now. One query. */
async function unreadRowsOf(ctx, dutyKey) {
  const { rows } = await ctx.store.query("unread_reports", {
    where: [{ field: "duty_id", op: "=", value: dutyKey }],
    limit: ROWS_PER_REPORT,
  });
  return rows;
}

/**
 * A report is being finished: the operations, for the transaction that finishes it, that leave it unread
 * for everyone on its board but `except`, the person who marked it done themselves, whose own row from
 * an earlier finish goes. Answers them with the uids it will be unread for.
 *
 * Never throws. When the board's people cannot be read, or the run cannot afford to, it answers nothing
 * to write: the report is finished and in Done either way.
 */
export async function fileUnreadOps(ctx, project, duty, { except = null, now = Date.now() } = {}) {
  try {
    if (!canAfford(ctx, 1)) {
      console.log(`unread rows for ${duty.key} skipped: the run has no calls left`);
      return { ops: [], uids: [] };
    }
    const people = await boardPeople(ctx, project);
    if (except) people.delete(except);
    const uids = [...people];
    const ops = uids.map((uid) =>
      putOp("unread_reports", unreadKey(uid, duty.key), { uid, project_id: project.key, duty_id: duty.key, finished_at: now, created_at: now }));
    if (except) ops.push(deleteOp("unread_reports", unreadKey(except, duty.key)));
    return { ops, uids };
  } catch (err) {
    console.log("filing unread rows failed (ignored):", err && err.message);
    return { ops: [], uids: [] };
  }
}

/**
 * A report is leaving `done`, or stops being a report: the operations, for the transaction that changes
 * it, that leave it unread for nobody. Never throws; rows it could not read stay, inert.
 */
export async function clearUnreadOps(ctx, duty) {
  try {
    if (!canAfford(ctx, 1)) return [];
    return (await unreadRowsOf(ctx, duty.key)).map((r) => deleteOp("unread_reports", r.key));
  } catch (err) {
    console.log("clearing unread rows failed (ignored):", err && err.message);
    return [];
  }
}

/** A report's duty row is gone, so nothing can file for it again: its rows go. Never throws. */
export async function removeUnread(ctx, dutyKey) {
  try {
    const keys = (await unreadRowsOf(ctx, dutyKey)).map((r) => r.key);
    if (!keys.length) return 0;
    return await ctx.store.delete("unread_reports", keys);
  } catch (err) {
    console.log("removing unread rows failed (ignored):", err && err.message);
    return 0;
  }
}

/**
 * A person is leaving a board: their unread rows on it go, a page at a time while the run can afford one.
 * Called while they are still a member, before the membership row is deleted, so that someone added to
 * the board again afterwards never loses a row to a removal still running. A report finished meanwhile
 * may leave them a row, which names a duty they can no longer read, and ages out. Never throws.
 */
export async function dropUnreadOf(ctx, projectKey, uid) {
  let total = 0;
  try {
    while (canAfford(ctx, 2)) {
      const { rows } = await ctx.store.query("unread_reports", {
        where: [
          { field: "uid", op: "=", value: uid },
          { field: "project_id", op: "=", value: projectKey },
        ],
        keys_only: true,
        limit: UNREAD_PAGE,
      });
      if (!rows.length) break;
      total += await ctx.store.delete("unread_reports", rows.map((r) => r.key));
      if (rows.length < UNREAD_PAGE) break;
    }
  } catch (err) {
    console.log("dropping a member's unread rows failed (ignored):", err && err.message);
  }
  return total;
}

/**
 * Forget rows for reports nobody opened in UNREAD_KEPT_MS. Answers how many went.
 *
 * A row found old may be written again before it is deleted, by its report being sent back and
 * finished again. So the rows are read a second time after their duties, and those still old go under
 * the revision of the duty as it was read: a finish before that second read shows in it and the row is
 * left alone, and a finish after it moves the duty on, so this run's write is refused whole and the
 * next run tries again.
 */
export async function sweepStaleUnread(ctx, now = Date.now(), limit = STALE_SWEPT_PER_TICK) {
  if (!affordable(ctx, STALE_SWEEP_CALLS, 1)) return 0;
  const cutoff = now - UNREAD_KEPT_MS;
  const found = await ctx.store.query("unread_reports", {
    where: [{ field: "finished_at", op: "<", value: cutoff }],
    limit,
  });
  if (!found.rows.length) return 0;
  const duties = await ctx.store.getMany("duties", [...new Set(found.rows.map((r) => r.duty_id))]);
  const orphans = found.rows.filter((r) => !duties.has(r.duty_id)).map((r) => r.key);
  const removed = orphans.length ? await ctx.store.delete("unread_reports", orphans) : 0;
  const held = found.rows.filter((r) => duties.has(r.duty_id)).map((r) => r.key);
  if (!held.length) return removed;

  const still = [...(await ctx.store.getMany("unread_reports", held)).values()].filter((r) => r.finished_at < cutoff);
  if (!still.length) return removed;
  const ops = [
    ...[...new Set(still.map((r) => r.duty_id))].flatMap((id) => putDuty(duties.get(id), {})),
    ...still.map((r) => deleteOp("unread_reports", r.key)),
  ];
  try {
    await writeDutyOps(ctx, ops);
  } catch (err) {
    if (err.status !== 409) throw err;
    return removed;
  }
  return removed + still.length;
}

/**
 * A board is being deleted, with its duties already gone: remember that its unread rows are to go, before
 * the board row does. `before` keeps a board made later under the same id out of it. Never throws.
 */
export async function markBoardUnread(ctx, projectKey, now = Date.now()) {
  try {
    await ctx.store.putOne(UNREAD_SWEEPS, projectKey, { project_id: projectKey, before: now });
  } catch (err) {
    console.log("recording a deleted board's unread rows failed (ignored):", err && err.message);
  }
}

/**
 * Delete a deleted board's unread rows from before it was deleted, up to `pages` pages and while the run
 * can afford one beside retiring the record, which goes with the last page. Never throws: whatever is
 * left, the clock takes up from the record, and without a record the rows age out. Answers how many
 * rows went and how many pages it took.
 */
export async function sweepBoardUnread(ctx, projectKey, before, pages = BOARD_PAGES_PER_RUN) {
  let removed = 0;
  let taken = 0;
  try {
    while (taken < pages && canAfford(ctx, 3)) {
      taken++;
      const { rows } = await ctx.store.query("unread_reports", {
        where: [
          { field: "project_id", op: "=", value: projectKey },
          { field: "finished_at", op: "<", value: before },
        ],
        keys_only: true,
        limit: UNREAD_PAGE,
      });
      if (rows.length) removed += await ctx.store.delete("unread_reports", rows.map((r) => r.key));
      if (rows.length < UNREAD_PAGE) {
        await ctx.store.delete(UNREAD_SWEEPS, [projectKey]);
        break;
      }
    }
  } catch (err) {
    console.log("deleting a board's unread rows failed (ignored):", err && err.message);
  }
  return { removed, pages: taken };
}

/** The clock: go on with the unread rows of boards deleted with more than their request could delete. */
export async function sweepDeletedBoardsUnread(ctx) {
  if (!canAfford(ctx, 4)) return 0;
  const { rows } = await ctx.store.query(UNREAD_SWEEPS, { limit: BOARDS_SWEPT_PER_RUN });
  let removed = 0;
  let pages = BOARD_PAGES_PER_RUN;
  for (const row of rows) {
    if (pages <= 0) break;
    const swept = await sweepBoardUnread(ctx, row.key, row.before, pages);
    removed += swept.removed;
    pages -= swept.pages;
  }
  return removed;
}

/**
 * `POST /reports/read` — `{ duty_ids: [...] }`, or `{ all: true, project_id? }`. The caller has read
 * these reports.
 *
 * By id no board is read, on purpose: each key starts with the caller's own uid, so nothing but the
 * caller's rows can be named, and someone who has left a board can still clear theirs. `all` takes a
 * page of the caller's rows, of one board when `project_id` names it, and says whether there are `more`.
 * `removed` is what the datastore deleted, so of two requests for the same rows only one counts them.
 */
export async function readReports(ctx, body) {
  const caller = requireHuman(ctx.caller);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("send duty_ids, or all: true");
  const byIds = body.duty_ids != null;
  if (byIds === (body.all === true)) throw badRequest("send duty_ids, or all: true");

  if (byIds) {
    const ids = body.duty_ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_READ_IDS) {
      throw badRequest(`'duty_ids' must be a list of 1 to ${MAX_READ_IDS} duty ids`);
    }
    const keys = new Set(ids.map((id, i) => unreadKey(caller.uid, str(id, `duty_ids[${i}]`, { required: true, max: 64 }))));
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
