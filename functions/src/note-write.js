// Changing a board's notes without undoing someone else's change to them.
//
// A note's row holds its text, its place on the Notes page, its file count and the record of its current
// suggestions (`suggestion_ids`, duties.js), and each is written by a different request: a person moving
// or editing it, a file arriving, a review filing a suggestion from it, a person removing one. Every write
// stores the whole row, so two at once would each put back what the other changed, and one that read a
// note just before it was deleted would put it back. So notes are guarded (row-write.js): of two writes
// that read the same revision only one commits, the other is built again from the row as it is then, and
// a note that is gone by then is not written at all.
//
// EVERY WRITE OF A NOTE'S ROW GOES THROUGH HERE, apart from making it: a write that does not would put
// back an older revision and whatever the note held then.

import { conflict, notFound, unavailable } from "./http.js";
import { guardInPlace, guardedDelete, guardedPut, lostRace, rowRev } from "./row-write.js";
import { isUniqueViolation, stripMeta } from "./store.js";

export const NOTE_LOCKS = "note_writes";
const NOTE = { locks: NOTE_LOCKS, projectOf: (key, row) => row.project_id };
/** A write that loses this often is told to retry. A review may file several suggestions from one note at
 *  once, and of writes that meet in step one wins each round, so ten at once all land. The function's
 *  runtime has no timer to wait between attempts with: each reads the note again first. */
const ATTEMPTS = 10;
/** Notes recorded per transaction by `recordNotes`: two or three operations each. */
const RECORD_CHUNK = 50;

const refused = () => unavailable("notes cannot be changed right now: the datastore index that keeps two changes from undoing each other is not in place — try again shortly");

/**
 * Write rows of `duties` together, the notes among them guarded. `change(rows)` gets every row in `keys`
 * as it is now — a Map by key, read again on every attempt, a row that is gone absent — and answers (or
 * resolves to) `{ set, remove, ops }`: the fields to change on each note (`set`, an object by key), the
 * notes to delete (`remove`), and any other operations to commit with them; or null to write nothing. A
 * row not named in `set` or `remove` is only read, and a note that is gone is never written back.
 * Answers the notes as written, by key, or null.
 *
 * `change` runs again whenever another write of one of the notes commits first, so it must decide from
 * the rows it is given, and read again anything else its write depends on. What it throws is the
 * caller's and is not retried; nor is a refusal by a unique index of the caller's own (`api_ref`), which
 * reaches the caller as it would from a plain transaction.
 */
export async function writeNotes(ctx, keys, change) {
  if (!(await guardInPlace(ctx, NOTE))) throw refused();
  for (let attempt = 1; ; attempt++) {
    const rows = await ctx.store.getMany("duties", keys);
    const out = await change(new Map([...rows].map(([key, row]) => [key, stripMeta(row)])));
    if (!out) return null;
    const now = Date.now();
    const ops = [...(out.ops || [])];
    const read = new Map();
    const written = new Map();
    for (const [key, set] of Object.entries(out.set || {})) {
      const row = rows.get(key);
      if (!row) continue;
      if (row.kind !== "note") throw new Error(`'${key}' is not a note: only a note's row is written through its guard`);
      const write = guardedPut(NOTE, "duties", key, row, set, now);
      ops.push(...write.ops);
      read.set(key, rowRev(row));
      written.set(key, { ...write.next, key });
    }
    for (const key of out.remove || []) {
      const row = rows.get(key);
      if (!row) continue;
      if (row.kind !== "note") throw new Error(`'${key}' is not a note: only a note's row is written through its guard`);
      ops.push(...guardedDelete(NOTE, "duties", key, row, now));
      read.set(key, rowRev(row));
    }
    if (!ops.length) return written;
    try {
      await ctx.store.transaction(ops);
      return written;
    } catch (err) {
      if (!isUniqueViolation(err) || !(await lostAnyRace(ctx, read))) throw err;
      if (attempt >= ATTEMPTS) throw conflict("this note was being changed by several requests at once — try again");
    }
  }
}

/**
 * Change one note: `fields(note)` answers the fields to set from the note as it is now, read again on
 * every attempt, and `ops` are committed with them. A 404 once the note is gone: it is not put back.
 */
export async function changeNote(ctx, key, fields, ops = []) {
  const written = await writeNotes(ctx, [key], async (rows) => (rows.has(key) ? { set: { [key]: await fields(rows.get(key)) }, ops } : null));
  if (!written || !written.has(key)) throw notFound(`note '${key}' not found`);
  return written.get(key);
}

/**
 * Whether any of these notes, read at these revisions, was written by someone else first. A revision
 * that moved answers it with one read; only when none did is each note's lock looked for, which is the
 * case of a refusal that was the caller's own.
 */
async function lostAnyRace(ctx, read) {
  const current = await ctx.store.getMany("duties", [...read.keys()]);
  for (const [key, rev] of read) if (rowRev(current.get(key)) !== rev) return true;
  let lost = false;
  for (const [key, rev] of read) if (await lostRace(ctx, NOTE, key, rev, current.get(key))) lost = true;
  return lost;
}

/**
 * Store what was worked out about each note (`fields`, by key: its current suggestions, or how far that
 * has got) onto the notes as they were read before it was worked out (`rows`). A note written since — a
 * suggestion filed from it or removed, a person's edit — has a later revision, so its write is refused
 * by the lock: what was worked out may be out of date, and the note is left to be looked at again.
 * `spend()` is asked before each datastore call and answers false when the request has no calls left.
 * Answers the keys written.
 */
export async function recordNotes(ctx, rows, fields, spend) {
  if (!rows.length) return [];
  if (!spend() || !(await guardInPlace(ctx, NOTE))) return [];
  const recorded = [];
  for (let i = 0; i < rows.length; i += RECORD_CHUNK) {
    let chunk = rows.slice(i, i + RECORD_CHUNK);
    // A refused chunk is tried once more without the notes that moved on; a second refusal leaves it.
    for (let attempt = 1; chunk.length && attempt <= 2; attempt++) {
      if (!spend()) return recorded;
      const now = Date.now();
      const ops = chunk.flatMap((row) => guardedPut(NOTE, "duties", row.key, row, fields.get(row.key), now).ops);
      try {
        await ctx.store.transaction(ops);
        recorded.push(...chunk.map((row) => row.key));
        break;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        if (!spend()) return recorded;
        const current = await ctx.store.getMany("duties", chunk.map((row) => row.key));
        chunk = chunk.filter((row) => current.has(row.key) && rowRev(current.get(row.key)) === rowRev(row));
      }
    }
  }
  return recorded;
}
