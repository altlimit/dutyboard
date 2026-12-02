// A thin shape-normalising layer over `env.datastore`, so the handlers read like the
// domain and not like the wire.
//
// Two things it normalises. First, a batch get answers positionally with nulls for
// misses on one path and omits misses on another — handlers should not care, so this
// resolves by key either way. Second, documents come back as `{key, data, created,
// updated}` and every handler wants the two merged; `flat()` does that once.

import { notFound } from "./http.js";

/** Per-isolate memo for ensureUniqueIndex. Keyed by collection+fields, so it survives
 *  across requests on the same isolate and costs one call per cold start. */
const ensured = new Map();

export function makeStore(env, instance, namespace) {
  if (!env.datastore) {
    throw new Error("this function has no datastore grant — deploy it with --grants datastore:<instance>=full");
  }
  const target = namespace ? { instance, namespace } : { instance };

  const store = {
    target,

    /** Upsert. `docs` is `[{ key?, data }]`; a missing key gets the instance's auto-id. */
    async put(collection, docs) {
      const res = await env.datastore.put(target, collection, docs);
      return res.keys;
    },

    async putOne(collection, key, data) {
      const keys = await store.put(collection, [{ key, data }]);
      return keys[0];
    },

    /** Point-read one document, or null. */
    async get(collection, key) {
      const res = await env.datastore.get(target, collection, [key]);
      return pick(res.documents, key);
    },

    async getOrFail(collection, key, what) {
      const doc = await store.get(collection, key);
      if (!doc) throw notFound(`${what || collection} '${key}' not found`);
      return doc;
    },

    /** Point-read many; returns a Map keyed by document key, misses absent. */
    async getMany(collection, keys) {
      if (!keys.length) return new Map();
      const res = await env.datastore.get(target, collection, keys);
      const out = new Map();
      for (const d of res.documents || []) if (d && d.key != null) out.set(String(d.key), flat(d));
      return out;
    },

    /**
     * Structured query. Returns `{ rows, cursor }` with rows already flattened.
     *
     * A `keys_only` query answers `{ keys: [...] }` rather than `{ documents: [...] }` —
     * it never reads the data column at all. Both shapes are normalised to rows carrying
     * at least `key`, so a caller that only wanted keys does not have to know which field
     * the answer arrived in. Reading only `documents` here silently returns nothing for
     * every keys-only query, which looks exactly like "there was nothing to delete".
     */
    async query(collection, request) {
      const res = await env.datastore.query(target, collection, request);
      if (Array.isArray(res.keys)) {
        return { rows: res.keys.map((key) => ({ key: String(key) })), cursor: res.cursor || null };
      }
      return { rows: (res.documents || []).map(flat), cursor: res.cursor || null };
    },

    /**
     * How many rows match, counted only as far as `cap`.
     *
     * Keys-only, so it never reads the data column, and bounded, so asking costs the same
     * whether the true answer is `cap` or a million. That is the whole point: these counts
     * exist to refuse writes that would grow a collection without bound, and a guard whose
     * own cost grows without bound is not a guard.
     */
    async countAtMost(collection, where, cap) {
      const { rows } = await store.query(collection, { where, keys_only: true, limit: cap });
      return rows.length;
    },

    async delete(collection, keys) {
      const res = await env.datastore.delete(target, collection, keys);
      return res.deleted;
    },

    /** Atomic multi-collection write — the reason this service is a function at all. */
    async transaction(operations) {
      return env.datastore.transaction(target, operations);
    },

    /**
     * Make sure a UNIQUE index exists. Once it does, the isolate does not ask again.
     *
     * Auto-indexing creates what a query needs, and what a query needs is never unique — so
     * an index that exists to REFUSE writes has to be asked for. Doing it here rather than
     * at provisioning time means an install that predates the constraint gains it on its
     * next claim, and the runbook does not grow a step whose omission is invisible.
     *
     * Returns whether the index is in place, so /health can report it and a write that depends
     * on it can refuse to go ahead: a constraint that is silently absent is worse than one that was
     * never claimed to exist. Only success is remembered — a failure is asked again next time, so a
     * datastore that was briefly unreachable does not leave an isolate without the constraint for
     * the rest of its life.
     */
    async ensureUniqueIndex(collection, fields) {
      const memo = `${collection}:${fields.join(",")}`;
      if (ensured.has(memo)) return ensured.get(memo);
      const ok = await env.datastore
        .createIndex(target, collection, fields, true)
        .then(() => true)
        .catch((err) => {
          // Already there is the common case and is success. Anything else is not: it means
          // the constraint is NOT enforced, and the caller has to be able to say so.
          if (/already exists|ALREADY_EXISTS/i.test(String(err && err.message))) return true;
          console.log(`could not create unique index ${memo}:`, err && err.message);
          return false;
        });
      if (ok) ensured.set(memo, true);
      return ok;
    },
  };
  return store;
}

/** Merge a `{key, data, created, updated}` envelope into one object. */
export function flat(doc) {
  if (!doc) return null;
  return { ...(doc.data || {}), key: String(doc.key), _created: doc.created, _updated: doc.updated };
}

/** A row as `flat` gave it, back to the data that is stored. */
export function stripMeta(doc) {
  const { key, _created, _updated, ...data } = doc;
  return data;
}

/** The datastore's answer when a unique index refuses a write. Matched on both the code and
 *  the message because this arrives across an RPC boundary and only one of them may survive. */
export function isUniqueViolation(err) {
  const code = err && (err.code || (err.cause && err.cause.code));
  return code === "ALREADY_EXISTS" || /unique constraint/i.test(String((err && err.message) || ""));
}

function pick(documents, key) {
  for (const d of documents || []) {
    if (d && d.key != null && String(d.key) === String(key)) return flat(d);
  }
  // The positional form: a single-key get answers `[doc]` or `[null]`.
  if (documents && documents.length === 1 && documents[0] && documents[0].key == null) return flat(documents[0]);
  return null;
}

/** A transaction `put` op. Handlers build the whole document — duty rows are small,
 *  and we have just read the row we are changing, so a field-level mutate would buy
 *  nothing but a second set of semantics to get wrong. */
export const putOp = (collection, key, data) => ({ op: "put", collection, key, data });
export const deleteOp = (collection, key) => ({ op: "delete", collection, key });
