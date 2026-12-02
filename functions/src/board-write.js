// Changing a board's row without undoing someone else's change to it.
//
// One row holds the board's profile, runner, team pointer, rules version and notes clock, and each is
// written by a different request — an owner's save, a setup duty, the function's clock, a machine that
// made the repository. Every write stores the whole row, so two at once would each put back what the
// other changed; a profile put back that way can drop a board secret, and every machine then deletes
// its value. The datastore has no compare-and-set, so the row carries a revision (`rev`) and each write
// inserts a lock row naming the revision it replaces, under a unique index, in the same transaction as
// the row. Of two writes that read the same revision only one commits; the index refuses the other,
// which is built again from the row the first one left. It is the mechanism that keeps one agent from
// holding two duties (duties.js, `holder`).
//
// EVERY WRITE OF A BOARD ROW GOES THROUGH `writeBoard`, apart from making and deleting the board: a
// write that does not would put back an older revision and whatever the row held then.

import { conflict } from "./http.js";
import { ulid } from "./ids.js";
import { deleteOp, isUniqueViolation, putOp, stripMeta } from "./store.js";

export const BOARD_LOCKS = "board_writes";
/**
 * How long a lock row is kept: far longer than one request takes from reading the row to committing,
 * so a slow write based on an old revision still meets the lock that replaced it.
 */
const LOCK_KEPT_MS = 10 * 60_000;
/** Writes of one row land seconds apart at the busiest; a write that loses this often is told to retry. */
const ATTEMPTS = 6;

export const boardRev = (row) => (row && row.rev) || 0;
const replaces = (key, rev) => `${key}:${rev}`;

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
 */
export async function writeBoard(ctx, key, change) {
  await ctx.store.ensureUniqueIndex(BOARD_LOCKS, ["replaces"]);
  for (let attempt = 1; ; attempt++) {
    const row = await ctx.store.get("projects", key);
    if (!row) return null;
    const out = change(stripMeta(row));
    if (!out) return null;
    const rev = boardRev(row);
    const now = Date.now();
    const lock = `${key}:${rev}:${ulid(now)}`;
    // The locks this row's writes took, kept long enough to refuse a slow write, then deleted with a later one.
    const held = row.rev_locks || [];
    const expired = held.filter(([, at]) => now - at >= LOCK_KEPT_MS);
    const next = {
      ...stripMeta(row),
      ...out.set,
      rev: rev + 1,
      rev_locks: [...held.filter(([, at]) => now - at < LOCK_KEPT_MS), [lock, now]],
    };
    try {
      await ctx.store.transaction([
        ...(out.ops || []),
        putOp(BOARD_LOCKS, lock, { project_id: key, replaces: replaces(key, rev), at: now }),
        ...expired.map(([k]) => deleteOp(BOARD_LOCKS, k)),
        putOp("projects", key, next),
      ]);
      return { ...next, key };
    } catch (err) {
      if (!isUniqueViolation(err) || !(await lostRace(ctx, key, rev))) throw err;
      if (attempt >= ATTEMPTS) throw conflict("this board was being changed by several requests at once — try again");
    }
  }
}

/**
 * Whether a write refused by a unique index lost to another write of the row (and should be built
 * again), rather than being refused by an index of the caller's own.
 */
async function lostRace(ctx, key, rev) {
  if (boardRev(await ctx.store.get("projects", key)) !== rev) return true;
  const { rows } = await ctx.store.query(BOARD_LOCKS, { where: [{ field: "replaces", op: "=", value: replaces(key, rev) }], limit: 10, keys_only: true });
  if (!rows.length) return false;
  // A lock for the revision the row is still at: the write that took it was undone afterwards by one
  // that did not come through here — a function deployed before this was, still answering for a while
  // after an upgrade. Cleared, or no write of this board would ever commit again.
  await ctx.store.delete(BOARD_LOCKS, rows.map((r) => r.key));
  return true;
}
