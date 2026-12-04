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
// Rows are filed and cleared after the write that moved the duty, and can never fail it: a report whose
// rows could not be written is still done, and in Done. What keeps two of those late writes in order is
// a mark of the duty's own:
//
//   unread_marks     key "<duty_id>"         { project_id, gen, at }
//
// `gen` is the revision the duty row had after the transition whose rows were settled last. Each filing
// or clearing is one transaction that writes the mark with its rows, under the mark's own revision
// (row-write.js), and only when its `gen` is newer than the mark's. So a finish that files late, after
// the report was sent back and finished again, changes nothing; and so does a reopen that clears late.
// The clock deletes old rows under the same mark, without touching the duty row.
//
// A row whose duty row is gone cannot be written again (a duty's id is never reused), so anyone may
// delete it at any time. That is how a removed duty's rows and a deleted board's rows go.
//
// A row that a failed write leaves behind is inert: the console shows one only while its duty is a done
// report, and the clock forgets it after UNREAD_KEPT_MS.

import { badRequest, str } from "./http.js";
import { requireHuman, resolveProject } from "./identity.js";
import { affordable, canAfford } from "./budget.js";
import { deleteOp, isUniqueViolation, putOp } from "./store.js";
import { DUTY_LOCKS } from "./duty-write.js";
import { guardInPlace, guardedPut } from "./row-write.js";
import { ulid } from "./ids.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a report nobody opened stays unread. The same age as the finishes the boards page keeps. */
export const UNREAD_KEPT_MS = 90 * DAY_MS;

export const UNREAD_MARKS = "unread_marks";
/** A mark's writes take their locks beside the duties', which the clock already forgets by age. */
const MARK = { locks: DUTY_LOCKS, prefix: "unread/", projectOf: (_, row) => row.project_id, sweepLocks: true };

/** Ids one `/reports/read` may name. */
const MAX_READ_IDS = 50;
/** Rows one page of a sweep, or one "mark all read", takes. */
export const UNREAD_PAGE = 200;
/** One report's rows read at once: the owner and every member (26), with room for people who left since. */
const ROWS_PER_REPORT = 60;
/** Times one filing or clearing is built again after another write of the same report's mark won. */
const SETTLE_ATTEMPTS = 2;
/** The most one attempt costs: the mark, what its rows are built from, the lock index on a cold start, the transaction. */
const SETTLE_CALLS = 4;
const STALE_SWEPT_PER_TICK = 100;
/**
 * The most one run of the stale sweep costs: the old rows; their duties; two deletes for those whose
 * duty is gone, rows and marks; the others' marks; the rows again; the lock index on a cold start; and
 * the transaction.
 */
const STALE_SWEEP_CALLS = 8;
/** Boards deleted with unread rows left, one row for each deletion, waiting for the clock. */
export const UNREAD_SWEEPS = "unread_sweeps";
/** Pages of deleted boards' rows one request, or one run of the clock, goes through. */
const BOARD_PAGES_PER_RUN = 20;
const BOARDS_SWEPT_PER_RUN = 5;
/** One page of a deleted board's rows: the rows, their duties, a delete. */
const BOARD_PAGE_CALLS = 3;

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

/** The operations that write a report's mark under the revision it was read at (`mark`, or none yet). */
function markOps(projectKey, dutyKey, mark, gen, now) {
  return guardedPut(MARK, UNREAD_MARKS, dutyKey, mark || { project_id: projectKey }, { project_id: projectKey, gen, at: now }, now).ops;
}

/**
 * Settle a report's rows for the transition that left its duty row at revision `gen`: `build` answers
 * the operations, which are committed with the mark unless a later transition's were first. Answers
 * whether they were. Never throws.
 */
async function settleUnread(ctx, projectKey, dutyKey, gen, build) {
  try {
    for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
      if (!canAfford(ctx, SETTLE_CALLS)) {
        console.log(`unread rows of ${dutyKey} left as they are: the run has no calls left`);
        return false;
      }
      const mark = await ctx.store.get(UNREAD_MARKS, dutyKey);
      if (mark && mark.gen >= gen) return false;
      const ops = await build();
      if (!(await guardInPlace(ctx, MARK))) return false;
      try {
        await ctx.store.transaction([...markOps(projectKey, dutyKey, mark, gen, Date.now()), ...ops]);
        return true;
      } catch (err) {
        // Another write of this mark won: read it again, and see whether this one still counts.
        if (!isUniqueViolation(err)) throw err;
      }
    }
  } catch (err) {
    console.log(`settling unread rows of ${dutyKey} failed (ignored):`, err && err.message);
  }
  return false;
}

/**
 * A report was finished: unread for everyone on its board but `except`, the person who marked it done
 * themselves, whose own row from an earlier finish goes. `gen` is the duty row's revision after the
 * finish. Answers the uids it is now unread for, none when a later transition was settled first.
 * Never throws.
 */
export async function fileUnread(ctx, project, duty, { gen, except = null, now = Date.now() }) {
  let uids = [];
  const filed = await settleUnread(ctx, project.key, duty.key, gen, async () => {
    const people = await boardPeople(ctx, project);
    if (except) people.delete(except);
    uids = [...people];
    const ops = uids.map((uid) =>
      putOp("unread_reports", unreadKey(uid, duty.key), { uid, project_id: project.key, duty_id: duty.key, finished_at: now, created_at: now }));
    if (except) ops.push(deleteOp("unread_reports", unreadKey(except, duty.key)));
    return ops;
  });
  return filed ? uids : [];
}

/**
 * A report left `done`, or stopped being a report: unread for nobody. `gen` is the duty row's revision
 * after that. The mark is written even when there is nothing to delete, so a finish from before this
 * that files late is refused. Never throws.
 */
export function clearUnread(ctx, projectKey, duty, { gen }) {
  return settleUnread(ctx, projectKey, duty.key, gen, async () => (await unreadRowsOf(ctx, duty.key)).map((r) => deleteOp("unread_reports", r.key)));
}

/**
 * A duty's row is gone, so nothing files for it again: its mark goes, and with `rows` its rows (a duty
 * that was never a report has none). Never throws.
 */
export async function removeUnread(ctx, dutyKey, { rows = true } = {}) {
  try {
    const keys = rows ? (await unreadRowsOf(ctx, dutyKey)).map((r) => r.key) : [];
    if (keys.length) await ctx.store.delete("unread_reports", keys);
    await ctx.store.delete(UNREAD_MARKS, [dutyKey]);
  } catch (err) {
    console.log("removing unread rows failed (ignored):", err && err.message);
  }
}

/**
 * One page of the rows a person who left a board had on it, deleted by `commit`, which is given the
 * operations (members.js commits them under the record of that removal, and throws when it no longer
 * holds it). Answers how many went and whether none is left.
 */
export async function dropUnreadOf(ctx, projectKey, uid, commit) {
  const { rows } = await ctx.store.query("unread_reports", {
    where: [
      { field: "uid", op: "=", value: uid },
      { field: "project_id", op: "=", value: projectKey },
    ],
    keys_only: true,
    limit: UNREAD_PAGE,
  });
  if (!rows.length) return { removed: 0, done: true };
  await commit(rows.map((r) => deleteOp("unread_reports", r.key)));
  return { removed: rows.length, done: rows.length < UNREAD_PAGE };
}

/**
 * Forget rows for reports nobody opened in UNREAD_KEPT_MS. Answers how many went.
 *
 * Rows whose duty is gone are deleted, with their marks. A row whose duty is still there may be written
 * again before it is deleted, by its report being sent back and finished again. So the marks are read,
 * then the rows a second time, and those still old go in a transaction that writes each mark again
 * under the revision read: a filing before that second read shows in it and the row is left alone, and
 * a filing after it has moved the mark on, so this write is refused whole and the next run tries again.
 * The duty row is not written, so nothing a person or an agent does to the duty meanwhile is refused.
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
  const orphans = found.rows.filter((r) => !duties.has(r.duty_id));
  let removed = 0;
  if (orphans.length) {
    removed = await ctx.store.delete("unread_reports", orphans.map((r) => r.key));
    await ctx.store.delete(UNREAD_MARKS, [...new Set(orphans.map((r) => r.duty_id))]);
  }
  const held = found.rows.filter((r) => duties.has(r.duty_id));
  if (!held.length) return removed;

  const marks = await ctx.store.getMany(UNREAD_MARKS, [...new Set(held.map((r) => r.duty_id))]);
  const still = [...(await ctx.store.getMany("unread_reports", held.map((r) => r.key))).values()].filter((r) => r.finished_at < cutoff);
  if (!still.length || !(await guardInPlace(ctx, MARK))) return removed;
  const reports = new Map(still.map((r) => [r.duty_id, r.project_id]));
  const ops = [...reports].flatMap(([dutyKey, projectKey]) => {
    const mark = marks.get(dutyKey);
    return markOps(projectKey, dutyKey, mark, (mark && mark.gen) || 0, now);
  });
  try {
    await ctx.store.transaction([...ops, ...still.map((r) => deleteOp("unread_reports", r.key))]);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return removed;
  }
  return removed + still.length;
}

/**
 * A board is being deleted, with its duties already gone: record, before the board row goes, that its
 * unread rows are still to go. One record for each deletion, so whoever finishes an earlier deletion of
 * a board of the same id does not retire this one. Answers the record, written or not. Never throws.
 */
export async function markBoardUnread(ctx, projectKey, now = Date.now()) {
  const record = { key: `${projectKey}:${ulid(now)}`, project_id: projectKey, before: now };
  try {
    await ctx.store.putOne(UNREAD_SWEEPS, record.key, { project_id: projectKey, before: now });
  } catch (err) {
    console.log("recording a deleted board's unread rows failed (ignored):", err && err.message);
  }
  return record;
}

/**
 * Delete the unread rows a board's deletion left: those finished up to that deletion whose duty is
 * gone. A board made since under the same id keeps its own, whose duties exist, even from the same
 * millisecond; rows it files later are past `before` and are not read at all, and those read and kept
 * are passed by the cursor, so the sweep ends however many there are. Goes through up to `pages` pages while the run can afford one beside retiring the
 * record, which goes after the last page. Never throws: whatever is left, the clock takes up from the
 * record, and without a record the rows age out. Answers how many rows went and how many pages it read.
 */
export async function sweepBoardUnread(ctx, record, pages = BOARD_PAGES_PER_RUN) {
  let removed = 0;
  let taken = 0;
  try {
    let cursor = null;
    while (taken < pages && canAfford(ctx, BOARD_PAGE_CALLS + 1)) {
      taken++;
      const page = await ctx.store.query("unread_reports", {
        where: [
          { field: "project_id", op: "=", value: record.project_id },
          { field: "finished_at", op: "<=", value: record.before },
        ],
        order: [{ field: "finished_at", dir: "asc" }],
        limit: UNREAD_PAGE,
        ...(cursor ? { cursor } : {}),
      });
      const duties = page.rows.length ? await ctx.store.getMany("duties", [...new Set(page.rows.map((r) => r.duty_id))]) : new Map();
      const gone = page.rows.filter((r) => !duties.has(r.duty_id)).map((r) => r.key);
      if (gone.length) removed += await ctx.store.delete("unread_reports", gone);
      if (page.rows.length < UNREAD_PAGE || !page.cursor) {
        await ctx.store.delete(UNREAD_SWEEPS, [record.key]);
        break;
      }
      cursor = page.cursor;
    }
  } catch (err) {
    console.log("deleting a board's unread rows failed (ignored):", err && err.message);
  }
  return { removed, pages: taken };
}

/** The clock: go on with the unread rows of boards deleted with more than their request could delete. */
export async function sweepDeletedBoardsUnread(ctx) {
  if (!canAfford(ctx, BOARD_PAGE_CALLS + 2)) return 0;
  const { rows } = await ctx.store.query(UNREAD_SWEEPS, { limit: BOARDS_SWEPT_PER_RUN });
  let removed = 0;
  let pages = BOARD_PAGES_PER_RUN;
  for (const record of rows) {
    if (pages <= 0) break;
    const swept = await sweepBoardUnread(ctx, record, pages);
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
