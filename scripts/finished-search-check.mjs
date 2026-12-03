import assert from "node:assert/strict";
import { build } from "esbuild";
import { effectScope, ref } from "vue";

globalThis.localStorage = {
  getItem: (key) => key === "dutyboard.id_token" ? "test-token" : null,
};

const { outputFiles: [module] } = await build({
  entryPoints: ["app/src/lib/useFinishedSearch.js"],
  bundle: true,
  format: "esm",
  external: ["vue"],
  define: { "import.meta.env": "{}" },
  write: false,
});
const code = module.text.replaceAll('from "vue"', `from ${JSON.stringify(import.meta.resolve("vue"))}`);
const { useFinishedSearch } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));

const scope = effectScope();
const requests = [];
globalThis.fetch = (url, { signal }) => {
  assert.equal(new URL(url).pathname, "/fn/dutyboard/board/duty/search");
  const response = Promise.withResolvers();
  requests.push({ ...response, signal });
  return response.promise;
};

try {
  const { query, hits, searching, error, run, clear, patch, drop } = scope.run(() => useFinishedSearch(ref("board")));
  const hit = { duty_id: "first", title: "Original title", status: "failed", outcome_summary: "Original outcome" };
  const other = { duty_id: "second", title: "Other duty", status: "done" };
  const revised = { key: hit.duty_id, title: "Revised title" };

  patch({ ...revised, status: "queued" });
  assert.equal(hits.value, null, "a write with no search leaves results closed");

  hits.value = [hit, other];
  for (const status of ["done", "failed"]) {
    patch({ ...revised, status });
    assert.deepEqual(hits.value, [{ ...hit, title: revised.title, status }, other]);
  }
  for (const status of ["queued", "active", "needs_decision", "blocked"]) {
    hits.value = [hit, other];
    patch({ ...revised, status });
    assert.deepEqual(hits.value, [other], `a duty in ${status} leaves finished search`);
  }

  function searchFor(text) {
    query.value = text;
    const finished = run();
    const request = requests.shift();
    assert.ok(request, "search sent a request");
    return { ...request, finished };
  }

  hits.value = [hit, other];
  const pending = searchFor("work");
  patch({ ...revised, status: "queued" });
  patch({ key: other.duty_id, title: "Other work revised", status: "failed" });
  const deleted = { duty_id: "third", title: "Deleted", status: "done" };
  drop(deleted.duty_id);
  const changedOther = { ...other, title: "Other work revised", status: "failed" };
  assert.deepEqual(hits.value, [changedOther], "local writes apply before the response");
  pending.resolve(Response.json({ hits: [hit, other, deleted] }));
  await pending.finished;
  assert.deepEqual(hits.value, [changedOther], "a response preserves writes made during the request");

  const fresh = searchFor("work");
  fresh.resolve(Response.json({ hits: [hit] }));
  await fresh.finished;
  assert.deepEqual(hits.value, [hit], "a later search can find a duty finished again");

  const oldSuccess = searchFor("older");
  const oldFailure = searchFor("also older");
  const latest = searchFor("latest");
  oldSuccess.resolve(Response.json({ hits: [other] }));
  oldFailure.reject(new Error("old failure"));
  await Promise.all([oldSuccess.finished, oldFailure.finished]);
  assert.equal(searching.value, true, "older requests leave the current search pending");
  assert.equal(error.value, "");
  assert.deepEqual(hits.value, [hit], "older requests leave the current results in place");
  latest.resolve(Response.json({ hits: [other] }));
  await latest.finished;
  assert.deepEqual(hits.value, [other]);
  assert.equal(searching.value, false);

  const closed = searchFor("close");
  clear();
  assert.equal(closed.signal.aborted, true);
  closed.resolve(Response.json({ hits: [hit] }));
  await closed.finished;
  assert.equal(hits.value, null, "an in-flight response cannot reopen cleared search results");
  assert.equal(searching.value, false);

  const left = searchFor("leave the page");
  scope.stop();
  assert.equal(left.signal.aborted, true);
  left.resolve(Response.json({ hits: [hit] }));
  await left.finished;
  assert.equal(hits.value, null, "a response cannot populate results after leaving the page");
} finally {
  scope.stop();
}
console.log("✔ finished search keeps local writes across delayed responses and discards old or cleared requests");
