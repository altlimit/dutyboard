// Writing a row without undoing someone else's write of it.
//
// The datastore has no compare-and-set, and every write here stores a whole row, so two writes that
// read the same row would each put back what the other changed. A guarded row carries a revision
// (`rev`), and each write inserts a lock row naming the revision it replaces, under a unique index on
// `replaces`, in the same transaction as the row. Of two writes that read the same revision only one
// commits; the index refuses the other, which reads the row again and is built again from it.
//
// A guarded row is only ever written this way: a write that does not come through here puts back an
// older revision and whatever the row held then. Boards, notes, duties and their holders are guarded.

import { deleteOp, putOp, stripMeta } from "./store.js";
import { ulid } from "./ids.js";

/**
 * How long a lock row is kept, and the youngest one that is ever deleted: far longer than one attempt
 * takes from reading the row to committing — two datastore calls with nothing but building the write
 * between them — so a slow write based on an old revision still meets the lock that replaced it, and no
 * lock a write may still be counting on is ever removed.
 */
export const LOCK_KEPT_MS = 10 * 60_000;

export const rowRev = (row) => (row && row.rev) || 0;
const replaces = (guard, key, rev) => `${guard.prefix || ""}${key}:${rev}`;

/**
 * The lock for one write of `row` (key `key`, as read), and the locks it keeps listed on the row: its
 * own and those still too young to delete, while the older ones go in the same transaction.
 * `guard` is `{ locks, projectOf(row) }`: the lock collection, and the board each row belongs to (so a
 * board's locks are deleted with it).
 */
function lockFor(guard, key, row, now) {
  const rev = rowRev(row);
  const previous = replaces(guard, key, rev);
  const lock = putOp(guard.locks, `${previous}:${ulid(now)}`, { project_id: guard.projectOf(key, row), replaces: previous, at: now });
  // A clock can sweep these locks by age instead of growing a list on a frequently written row.
  if (guard.sweepLocks) return { rev, ops: [lock] };
  const held = row.rev_locks || [];
  return {
    rev,
    ops: [
      lock,
      ...held.filter(([, at]) => now - at >= LOCK_KEPT_MS).map(([k]) => deleteOp(guard.locks, k)),
    ],
    revLocks: [...held.filter(([, at]) => now - at < LOCK_KEPT_MS), [lock.key, now]],
  };
}

/** The operations that write `row` (as read) with `set` applied, under a lock on the revision read. */
export function guardedPut(guard, collection, key, row, set, now) {
  const lock = lockFor(guard, key, row, now);
  const next = { ...stripMeta(row), ...set, rev: lock.rev + 1 };
  if (lock.revLocks) next.rev_locks = lock.revLocks;
  return { next, ops: [...lock.ops, putOp(collection, key, next)] };
}

/**
 * The operations that delete `row` (as read), under a lock on the revision read: a write that read it
 * before is refused, so it cannot put the row back. The locks still listed on the row stay until they
 * are old, for the same reason, and go with the board.
 */
export function guardedDelete(guard, collection, key, row, now) {
  return [...lockFor(guard, key, row, now).ops, deleteOp(collection, key)];
}

/**
 * Whether a write of `key` at `rev`, refused by a unique index, met a lock on the revision it read (and
 * should be built again), rather than being refused by an index of the caller's own, which the caller
 * is left to handle. `current` is the row as it is now, when the caller has just read it.
 *
 * Nothing here decides that a lock is no longer needed from what the row looks like: another write can
 * commit between any two reads, and a lock taken by a write that has just won is exactly what keeps an
 * older read from being stored over it. Only a lock older than `LOCK_KEPT_MS` is ever deleted, which no
 * write can still be counting on. That age is how a lock left by a write that was later undone — by one
 * that did not come through here, a function deployed before this one still answering for a while after
 * an upgrade — stops holding the row: until then its writes are answered with a 409 to retry.
 */
export async function lostRace(ctx, guard, key, rev, current) {
  if (rowRev(current) !== rev) return true;
  // At most one: the index allows one lock per revision.
  const { rows } = await ctx.store.query(guard.locks, { where: [{ field: "replaces", op: "=", value: replaces(guard, key, rev) }], limit: 2 });
  if (!rows.length) return false;
  const now = Date.now();
  const aged = rows.filter((r) => now - (r.at || 0) >= LOCK_KEPT_MS);
  if (aged.length) await ctx.store.delete(guard.locks, aged.map((r) => r.key));
  return true;
}

/** Whether the unique index on `replaces` that keeps two writes apart is in place. Without it nothing
 *  stops two writes undoing each other, so a guarded write is refused rather than made unprotected. */
export const guardInPlace = (ctx, guard) => ctx.store.ensureUniqueIndex(guard.locks, ["replaces"]).catch(() => false);
