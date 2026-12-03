import assert from "node:assert/strict";
import { build } from "esbuild";
import { effectScope, ref } from "vue";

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
try {
  const { hits, patch } = scope.run(() => useFinishedSearch(ref("board")));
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
} finally {
  scope.stop();
}
console.log("✔ finished search keeps terminal updates and drops reopened hits");
