import { onScopeDispose, ref, watch } from "vue";
import { api } from "./altengine.js";

const REQUEST_TIMEOUT = 35000;

export function useFinishedSearch(projectId) {
  const query = ref("");
  const searching = ref(false);
  const hits = ref(null);
  const reindexing = ref(false);
  const reindexed = ref(0);
  const error = ref("");
  let session = new AbortController();
  let pendingChanges = null;

  function call(path, body, signal) {
    return api(path, body, { signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]) });
  }

  async function run({ reindexCount } = {}) {
    const q = query.value.trim();
    if (!q) return clear();
    const { signal } = session;
    // A response can already be on its way when a drawer write changes a hit.
    const changes = new Map();
    pendingChanges = changes;
    searching.value = true;
    error.value = "";
    try {
      const res = await call("/duty/search", { project_id: projectId.value, query: q, limit: 25 }, signal);
      if (pendingChanges !== changes) return;
      hits.value = (res.hits || []).flatMap((hit) => {
        const change = changes.get(hit.duty_id);
        return change === null ? [] : [{ ...hit, ...change }];
      });
      if (reindexCount !== undefined) reindexed.value = reindexCount;
    } catch (err) {
      if (pendingChanges !== changes) return;
      error.value = err.message;
      // Retain the empty result so a failed follow-up search can be retried from the panel.
      if (reindexCount === undefined) hits.value = null;
    } finally {
      if (pendingChanges === changes) {
        pendingChanges = null;
        searching.value = false;
      }
    }
  }

  function clear() {
    pendingChanges = null;
    session.abort();
    session = new AbortController();
    searching.value = false;
    reindexing.value = false;
    reindexed.value = 0;
    error.value = "";
    query.value = "";
    hits.value = null;
  }

  // Work that finished before search was configured is indexed a page at a time.
  async function reindex({ confirmWithSearch = false } = {}) {
    const { signal } = session;
    const id = projectId.value;
    reindexing.value = true;
    error.value = "";
    reindexed.value = 0;
    let indexed = 0;
    try {
      let cursor;
      do {
        const res = await call("/board/reindex", { project_id: id, cursor }, signal);
        indexed += res.indexed;
        if (!confirmWithSearch) reindexed.value = indexed;
        cursor = res.more ? res.cursor : null;
      } while (cursor);
      await run({ reindexCount: confirmWithSearch ? indexed : undefined });
    } catch (err) {
      if (!signal.aborted) error.value = err.message;
    } finally {
      if (!signal.aborted) reindexing.value = false;
    }
  }

  function drop(dutyId) {
    pendingChanges?.set(dutyId, null);
    if (hits.value) hits.value = hits.value.filter((hit) => hit.duty_id !== dutyId);
  }

  function patch(duty) {
    if (duty.status !== "done" && duty.status !== "failed") return drop(duty.key);
    const change = { title: duty.title, status: duty.status };
    pendingChanges?.set(duty.key, change);
    if (hits.value) {
      hits.value = hits.value.map((hit) => (
        hit.duty_id === duty.key ? { ...hit, ...change } : hit
      ));
    }
  }

  watch(projectId, clear, { flush: "sync" });
  onScopeDispose(() => {
    pendingChanges = null;
    session.abort();
  });

  return { query, searching, hits, reindexing, reindexed, error, run, clear, reindex, drop, patch };
}
