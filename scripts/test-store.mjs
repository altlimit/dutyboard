/** A collection's rows, counting every write to it, however it is made: a paged query knows when its rows moved. */
class Table extends Map {
  writes = 0;
  set(key, row) { this.writes++; return super.set(key, row); }
  delete(key) { this.writes++; return super.delete(key); }
  clear() { this.writes++; super.clear(); }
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
  get: async (c, k) => table(c).get(k) || null,
  getOrFail: async (c, k) => { const row = table(c).get(k); if (!row) throw new Error("not found"); return row; },
  getMany: async (c, keys) => new Map(keys.filter(k => table(c).has(k)).map(k => [k, table(c).get(k)])),
  putOne: async (c, k, data) => { table(c).set(k, { ...structuredClone(data), key: k }); return k; },
  query: async (c, { where, limit = 100, order = [], cursor } = {}) => {
    const [, start = "0", id = String(++pages)] = cursor ? cursor.split(":") : [];
    const kept = paged.get(id);
    const rows = kept && kept.writes === table(c).writes ? kept.rows : [...table(c).values()].filter(r => matches(r, where)).sort((a, b) => {
      for (const { field, dir } of order) if (a[field] !== b[field]) return (a[field] < b[field] ? -1 : 1) * (dir === "desc" ? -1 : 1);
      return 0;
    });
    const offset = Number(start);
    const more = rows.length > offset + limit;
    if (more) paged.set(id, { writes: table(c).writes, rows });
    else paged.delete(id);
    return { rows: rows.slice(offset, offset + limit), cursor: more ? `test:${offset + limit}:${id}` : null };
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
      else table(op.collection).set(op.key, { ...structuredClone(op.data), key: op.key });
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
