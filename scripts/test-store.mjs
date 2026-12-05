import assert from "node:assert/strict";

/** A collection's rows, counting every write to it, however it is made: a paged query knows when its rows moved. */
class Table extends Map {
  writes = 0;
  set(key, row) { this.writes++; return super.set(key, row); }
  delete(key) { this.writes++; return super.delete(key); }
  clear() { this.writes++; super.clear(); }
}
/** Two values of a field in ascending order, a missing one first. */
const compareValues = (a, b) => (a === b ? 0 : a == null ? (b == null ? 0 : -1) : b == null ? 1 : a < b ? -1 : a > b ? 1 : 0);

/**
 * Rows in a query's order as the datastore sorts them: by each ordered field, then by key, in the
 * direction of the last ordered field. Compares sort positions, `[...values, key]`, which is also what a
 * cursor holds, so a cursor goes on after the last row it answered however the collection changes since.
 */
function positions(order) {
  const dirs = [...order.map(({ dir }) => (dir === "desc" ? -1 : 1)), order.at(-1)?.dir === "desc" ? -1 : 1];
  const of = (row) => [...order.map(({ field }) => row[field]), row.key];
  const compare = (a, b) => {
    for (let i = 0; i < dirs.length; i++) {
      const c = compareValues(a[i] ?? null, b[i] ?? null);
      if (c) return c * dirs[i];
    }
    return 0;
  };
  return { of, compare };
}

/** What a write keeps: a plain copy, also of a row read through `fresh`. */
const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/**
 * A row as a read hands it back. The emulator runs functions in goja, which gives a new object for
 * every read of a field that holds one, so two reads of `row.a` are never `===`: code must compare
 * such values by what they hold. Each read here is its own copy, and so is each read of a nested field.
 */
function fresh(value) {
  if (value === null || typeof value !== "object") return value;
  return new Proxy(copy(value), {
    get(target, prop, receiver) {
      const field = Reflect.get(target, prop, receiver);
      return field !== null && typeof field === "object" ? fresh(field) : field;
    },
  });
}

export function testStore() {
const collections = new Map();
const table = (name) => { if (!collections.has(name)) collections.set(name, new Table()); return collections.get(name); };
// The rows a paged query matched, kept for its later pages while nothing in the collection is written,
// so a long paged read costs a filter and a sort once rather than once a page.
const paged = new Map();
let pages = 0;
const matches = (row, where = []) => where.every(({ field, op, value }) => op === "in" ? value.includes(row[field]) : op === ">" ? row[field] > value : op === "<=" ? row[field] <= value : op === "<" ? row[field] < value : op === ">=" ? row[field] >= value : row[field] === value);
// Single-field unique indexes, as the datastore keeps them: `api_ref` always, the rest once asked for.
// Nulls do not collide.
const unique = new Set(["duties.api_ref"]);
const store = {
  delete: async (c, keys) => { let n = 0; for (const k of keys) n += table(c).delete(k) ? 1 : 0; return n; },
  get: async (c, k) => { const row = table(c).get(k); return row ? fresh(row) : null; },
  getOrFail: async (c, k) => { const row = table(c).get(k); if (!row) throw new Error("not found"); return fresh(row); },
  getMany: async (c, keys) => new Map(keys.filter(k => table(c).has(k)).map(k => [k, fresh(table(c).get(k))])),
  putOne: async (c, k, data) => { table(c).set(k, { ...copy(data), key: k }); return k; },
  put: async (c, docs) => docs.map(({ key, data }) => { table(c).set(key, { ...copy(data), key }); return key; }),
  // A cursor is `test:<query>:<sort position of the last row answered>`, like the datastore's, so one
  // kept from an earlier request still goes on from the right row.
  query: async (c, { where, limit = 100, order = [], cursor } = {}) => {
    const [, id = String(++pages), last] = (cursor && /^test:(\d+):(.*)$/s.exec(cursor)) || [];
    const { of, compare } = positions(order);
    const kept = paged.get(id);
    const rows = kept && kept.writes === table(c).writes ? kept.rows : [...table(c).values()].filter(r => matches(r, where)).sort((a, b) => compare(of(a), of(b)));
    let offset = 0;
    if (last) {
      const after = JSON.parse(last);
      for (let high = rows.length; offset < high;) {
        const mid = (offset + high) >> 1;
        if (compare(of(rows[mid]), after) <= 0) offset = mid + 1;
        else high = mid;
      }
    }
    const answered = rows.slice(offset, offset + limit);
    const more = rows.length > offset + limit;
    if (more) paged.set(id, { writes: table(c).writes, rows });
    else paged.delete(id);
    return { rows: answered, cursor: more ? `test:${id}:${JSON.stringify(of(answered.at(-1)))}` : null };
  },
  countAtMost: async (c, where, cap) => [...table(c).values()].filter(r => matches(r, where)).slice(0, cap).length,
  ensureUniqueIndex: async (c, fields) => { if (fields.length === 1) unique.add(`${c}.${fields[0]}`); return true; },
  // All or nothing, and with no await between checking and writing, so two transactions started
  // together commit one after the other, as the datastore's do.
  transaction: async ops => {
    const deleted = new Set(ops.filter(op => op.op === "delete").map(op => `${op.collection}/${op.key}`));
    const taken = new Map();
    for (const op of ops) {
      if (op.op === "delete") continue;
      for (const [field, value] of Object.entries(op.data)) {
        const index = `${op.collection}.${field}`;
        if (value == null || !unique.has(index)) continue;
        const clash = [...table(op.collection).values()].some(r => r.key !== op.key && r[field] === value && !deleted.has(`${op.collection}/${r.key}`));
        if (clash || (taken.has(`${index}=${value}`) && taken.get(`${index}=${value}`) !== op.key)) throw new Error("unique constraint violation");
        taken.set(`${index}=${value}`, op.key);
      }
    }
    for (const op of ops) {
      if (op.op === "delete") table(op.collection).delete(op.key);
      else table(op.collection).set(op.key, { ...copy(op.data), key: op.key });
    }
  },
};

return { store, table };
}

/**
 * Count the datastore calls made through `store`, as a deployed function's `subRequests` limit
 * counts them. An empty `getMany` is not counted: the real store answers it without a call
 * (functions/src/store.js). `stop()` puts the uncounted methods back.
 */
export function countCalls(store) {
  const counter = { calls: 0, stop: () => Object.assign(store, original) };
  const original = { ...store };
  for (const [name, fn] of Object.entries(original)) {
    store[name] = async (...args) => {
      if (!(name === "getMany" && !args[1].length)) counter.calls++;
      return fn(...args);
    };
  }
  return counter;
}

/** Pause one matching store call just before the transport, and commit the competitor first. */
export async function interleaveStoreCall(store, method, matches, start, commitFirst) {
  const original = store[method];
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  let paused = false;
  store[method] = async (...args) => {
    if (!paused && matches(...args)) {
      paused = true;
      ready.resolve();
      await release.promise;
    }
    return original(...args);
  };
  const pending = start().then(value => ({ value }), error => ({ error }));
  const deadline = setTimeout(() => ready.reject(new Error("pending write never reached the barrier")), 3000);
  try {
    await Promise.race([ready.promise, pending.then(() => assert.fail("request completed before the barrier"))]);
    await commitFirst();
  } finally {
    clearTimeout(deadline);
    store[method] = original;
    release.resolve();
    await pending;
  }
  return pending;
}
