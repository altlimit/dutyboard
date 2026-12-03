import { canAfford } from "./budget.js";
import { conflict, unavailable } from "./http.js";
import { guardInPlace, guardedDelete, guardedPut, LOCK_KEPT_MS, rowRev } from "./row-write.js";
import { isUniqueViolation } from "./store.js";

export const DUTY_LOCKS = "duty_writes";
const guard = (collection) => ({
  locks: DUTY_LOCKS,
  prefix: `${collection}/`,
  projectOf: (_, row) => row.project_id,
  sweepLocks: true,
});
const DUTY = guard("duties");
const AGENT = guard("agents");
const SCHEDULE = guard("schedules");

// Every replacement or deletion of an existing work duty and every agent write must claim
// the revision it read, in the same transaction as the thread, holder and other side effects.
// Duties created under fresh IDs need no lock. Notes use their own guard in note-write.js.
export const putDuty = (row, set) => guardedPut(DUTY, "duties", row.key, row, set, Date.now()).ops;
export const deleteDutyRow = (row) => guardedDelete(DUTY, "duties", row.key, row, Date.now());
export const putAgent = (key, row, set) => guardedPut(AGENT, "agents", key, row, set, Date.now()).ops;
export const deleteAgentRow = (row) => guardedDelete(AGENT, "agents", row.key, row, Date.now());
// A schedule edit and the occurrence it files must contend on the same revision.
export const putSchedule = (row, set) => guardedPut(SCHEDULE, "schedules", row.key, row, set, Date.now()).ops;
export const deleteScheduleRow = (row) => guardedDelete(SCHEDULE, "schedules", row.key, row, Date.now());

/**
 * Commit the operations, possibly through another guarded writer when the transaction also
 * changes notes or a board. A stale transition is refused whole. The caller can reread the
 * state before retrying. Other unique-index failures keep their existing handling.
 */
export async function writeDutyOps(ctx, ops, commit = () => ctx.store.transaction(ops)) {
  const locks = ops.filter((op) => op.collection === DUTY_LOCKS);
  if (!locks.length) return commit();
  if (!(await guardInPlace(ctx, DUTY))) {
    throw unavailable("duties cannot be changed right now: the datastore index that protects concurrent changes is unavailable — try again shortly");
  }
  try {
    return await commit();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    for (const { prefix } of [DUTY, AGENT, SCHEDULE]) {
      const revisions = locks.filter((op) => op.data.replaces.startsWith(prefix)).map((op) => {
        const value = op.data.replaces;
        const colon = value.lastIndexOf(":");
        return [value.slice(prefix.length, colon), Number(value.slice(colon + 1))];
      });
      if (!revisions.length) continue;
      const current = await ctx.store.getMany(prefix.slice(0, -1), revisions.map(([key]) => key));
      if (revisions.some(([key, rev]) => rowRev(current.get(key)) !== rev || (prefix !== AGENT.prefix && !current.has(key)))) {
        if (prefix === SCHEDULE.prefix) {
          throw conflict("this schedule changed while the request was running — try again", { concurrent_schedule: true });
        }
        throw conflict("this duty or its holder changed while the request was running — try again", { concurrent_write: true });
      }
    }
    throw err;
  }
}

/** Keep delete locks too, until a request that read the old row can no longer be running. */
export async function sweepDutyLocks(ctx, now = Date.now()) {
  if (!canAfford(ctx, 2)) return;
  const { rows } = await ctx.store.query(DUTY_LOCKS, {
    where: [{ field: "at", op: "<=", value: now - LOCK_KEPT_MS }],
    order: [{ field: "at", dir: "asc" }],
    keys_only: true,
    limit: 200,
  });
  if (rows.length) await ctx.store.delete(DUTY_LOCKS, rows.map(({ key }) => key));
}
