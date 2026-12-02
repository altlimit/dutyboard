// Changing a board's row without undoing someone else's change to it.
//
// One row holds the board's profile, runner, team pointer, rules version and notes clock, and each is
// written by a different request — an owner's save, a setup duty, the function's clock, a machine that
// made the repository. Every write stores the whole row, so two at once would each put back what the
// other changed; a profile put back that way can drop a board secret, and every machine then deletes
// its value. So the row is guarded (row-write.js): it carries a revision, and of two writes that read the
// same revision only one commits; the other is built again from the row the first one left. It is the
// mechanism that keeps one agent from holding two duties (duties.js, `holder`).
//
// EVERY WRITE OF A BOARD ROW GOES THROUGH `writeBoard`, apart from making and deleting the board: a
// write that does not would put back an older revision and whatever the row held then.

import { conflict, unavailable } from "./http.js";
import { guardInPlace, guardedPut, lostRace, rowRev } from "./row-write.js";
import { isUniqueViolation, stripMeta } from "./store.js";

export const BOARD_LOCKS = "board_writes";
const BOARD = { locks: BOARD_LOCKS, projectOf: (key) => key };
/** Writes of one row land seconds apart at the busiest; a write that loses this often is told to retry. */
const ATTEMPTS = 6;

export const boardRev = rowRev;

/**
 * Write board `key`'s row. `change(row)` gets the row as it is now — read again on every attempt — and
 * answers `{ set, ops }`: the fields to change, and any other operations to commit with them; or null to
 * write nothing. Answers the row as written, with its `key`, or null when nothing was written or the
 * board is gone.
 *
 * `change` runs again whenever another write of the row commits first, so it must decide from the row it
 * is given, not from an earlier read. What it throws is the caller's — a 409 for a stale profile — and
 * is not retried; nor is a refusal by a unique index of the caller's own (`api_ref`), which reaches the
 * caller as it would from a plain transaction.
 *
 * Without the unique index nothing stops two writes undoing each other, so when it cannot be confirmed
 * nothing is read or written and the caller gets a 503: refused, not written unprotected.
 */
export async function writeBoard(ctx, key, change) {
  if (!(await guardInPlace(ctx, BOARD))) throw unavailable("this board cannot be changed right now: the datastore index that keeps two changes from undoing each other is not in place — try again shortly");
  for (let attempt = 1; ; attempt++) {
    const row = await ctx.store.get("projects", key);
    if (!row) return null;
    const out = change(stripMeta(row));
    if (!out) return null;
    const write = guardedPut(BOARD, "projects", key, row, out.set, Date.now());
    try {
      await ctx.store.transaction([...(out.ops || []), ...write.ops]);
      return { ...write.next, key };
    } catch (err) {
      if (!isUniqueViolation(err) || !(await lostRace(ctx, BOARD, key, rowRev(row), await ctx.store.get("projects", key)))) throw err;
      if (attempt >= ATTEMPTS) throw conflict("this board was being changed by several requests at once — try again");
    }
  }
}
