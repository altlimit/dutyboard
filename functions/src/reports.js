// Unread reports: which finished report duties a person has not opened yet.
//
// A report is a duty whose whole output is its outcome (`duties.report`). When one is done it waits,
// unread, for everyone who can see its board, until that person opens it:
//
//   unread_reports   key "<uid>:<duty_id>"   { uid, project_id, duty_id, finished_at, created_at }
//
// Ids only. A browser reads its own rows (backend/access.json) and then the duty itself through the
// `duties` rule, so a row left behind for someone who has left the board shows them nothing. The key
// makes every write here idempotent: a finish retried, or a report sent back and finished again,
// rewrites the same rows.
//
// Everything that files or clears rows runs after the write that moved the duty, and cannot fail it. A
// row that write leaves behind is inert: the console shows a row only while its duty is a done report,
// and the clock forgets rows after UNREAD_KEPT_MS.

import { badRequest, str } from "./http.js";
import { requireHuman, resolveProject } from "./identity.js";
import { affordable, canAfford } from "./budget.js";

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

/**
 * A report is done: unread for everyone on its board but `except`, the person who marked it done
 * themselves. Answers the uids it is now unread for. Never throws, and writes nothing when the run
 * cannot afford its two calls: the report is still in Done either way.
 */
export async function fileUnread(ctx, project, duty, { except = null, now = Date.now() } = {}) {
  try {
    if (!canAfford(ctx, 2)) {
      console.log(`unread rows for ${duty.key} skipped: the run has no calls left`);
      return [];
    }
    const uids = await boardPeople(ctx, project);
    if (except) uids.delete(except);
    if (!uids.size) return [];
    const people = [...uids];
    await ctx.store.put("unread_reports", people.map((uid) => ({
      key: unreadKey(uid, duty.key),
      data: { uid, project_id: project.key, duty_id: duty.key, finished_at: now, created_at: now },
    })));
    return people;
  } catch (err) {
    console.log("filing unread rows failed (ignored):", err && err.message);
    return [];
  }
}

/**
 * A report left `done`, stopped being a report or was removed: unread for nobody. `duty` is the row as
 * the caller read it, before its write.
 *
 * Only the rows of that finish go. A reopen whose clear runs late, after the duty was finished again,
 * would otherwise take the rows of the newer finish with it. Never throws.
 */
export async function clearUnread(ctx, duty) {
  try {
    const { rows } = await ctx.store.query("unread_reports", {
      where: [{ field: "duty_id", op: "=", value: duty.key }],
      limit: ROWS_PER_REPORT,
    });
    const keys = rows.filter((r) => !(duty.finished_at && r.finished_at > duty.finished_at)).map((r) => r.key);
    if (!keys.length) return 0;
    return await ctx.store.delete("unread_reports", keys);
  } catch (err) {
    console.log("clearing unread rows failed (ignored):", err && err.message);
    return 0;
  }
}

/**
 * A person left a board: their unread rows on it go, a page at a time while the run can afford one.
 * Anything left names duties they can no longer read, and ages out. Never throws.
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
      await ctx.store.delete("unread_reports", rows.map((r) => r.key));
      total += rows.length;
      if (rows.length < UNREAD_PAGE) break;
    }
  } catch (err) {
    console.log("dropping a member's unread rows failed (ignored):", err && err.message);
  }
  return total;
}

/** Forget rows for reports nobody opened in UNREAD_KEPT_MS. Answers how many went. */
export async function sweepStaleUnread(ctx, now = Date.now(), limit = STALE_SWEPT_PER_TICK) {
  // A query and a delete.
  if (!affordable(ctx, 2, 1)) return 0;
  const { rows } = await ctx.store.query("unread_reports", {
    where: [{ field: "finished_at", op: "<", value: now - UNREAD_KEPT_MS }],
    keys_only: true,
    limit,
  });
  if (!rows.length) return 0;
  await ctx.store.delete("unread_reports", rows.map((r) => r.key));
  return rows.length;
}

/**
 * `POST /reports/read` — `{ duty_ids: [...] }`, or `{ all: true, project_id? }`. The caller has read
 * these reports.
 *
 * By id no board is read, on purpose: each key starts with the caller's own uid, so nothing but the
 * caller's rows can be named, and someone who has left a board can still clear theirs. `all` takes a
 * page of the caller's rows, of one board when `project_id` names it, and says whether there are `more`.
 */
export async function readReports(ctx, body) {
  const caller = requireHuman(ctx.caller);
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
    const project = await resolveProject(caller, body.project_id, ctx.store);
    where.push({ field: "project_id", op: "=", value: project.key });
  }
  const { rows } = await ctx.store.query("unread_reports", { where, keys_only: true, limit: UNREAD_PAGE });
  if (rows.length) await ctx.store.delete("unread_reports", rows.map((r) => r.key));
  return { ok: true, removed: rows.length, more: rows.length === UNREAD_PAGE };
}
