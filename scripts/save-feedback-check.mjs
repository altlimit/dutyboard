#!/usr/bin/env node
// Exercise the actual Vue component with an in-memory renderer; no browser dependency.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse, compileScript } from "@vue/compiler-sfc";
import { createRenderer, h, nextTick, reactive } from "vue";

const source = await readFile(new URL("../app/src/components/SaveFeedback.vue", import.meta.url), "utf8");
const { descriptor } = parse(source);
const compiled = compileScript(descriptor, { id: "feedback-test", inlineTemplate: true }).content;
const code = compiled.replaceAll('from "vue"', `from ${JSON.stringify(import.meta.resolve("vue"))}`);
const { default: SaveFeedback } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
const node = (type, text = "") => ({ type, text, props: {}, children: [], parent: null });
const renderer = createRenderer({
  createElement: node,
  createText: text => node("text", text),
  createComment: text => node("comment", text),
  setText: (n, text) => { n.text = text; },
  setElementText: (n, text) => { n.text = text; n.children = []; },
  patchProp: (n, key, _, value) => { n.props[key] = value; },
  parentNode: n => n.parent,
  nextSibling: n => n.parent?.children[n.parent.children.indexOf(n) + 1],
  insert(n, parent, anchor) {
    if (n.parent) n.parent.children.splice(n.parent.children.indexOf(n), 1);
    n.parent = parent;
    const at = anchor ? parent.children.indexOf(anchor) : -1;
    if (at < 0) parent.children.push(n);
    else parent.children.splice(at, 0, n);
  },
  remove(n) { n.parent.children.splice(n.parent.children.indexOf(n), 1); n.parent = null; },
});
const props = reactive({ message: "", error: "", active: true });
const root = node("root");
const app = renderer.createApp({ render: () => h(SaveFeedback, props) });
app.mount(root);
const settle = async () => { await nextTick(); await nextTick(); await nextTick(); };
const find = (test, n = root) => test(n) ? n : n.children.map(child => find(test, child)).find(Boolean);
const status = () => find(n => n.props["aria-live"] === "polite");
const alert = () => find(n => n.props["aria-live"] === "assertive");
await settle();
const originalStatus = status();
assert.equal(status().text, "");
assert.equal(alert().text, "");
assert.equal(status().props.role, undefined, "an empty toast is not a status");
assert.equal(alert().props.role, undefined, "an empty toast is not an alert");
assert.equal(status().props["aria-atomic"], "true");
assert.equal(alert().props["aria-atomic"], "true");
props.message = "Saved.";
await settle();
assert.equal(status(), originalStatus, "live region remains mounted");
assert.equal(status().text, "Saved.");
assert.equal(status().props.role, "status");
assert.equal(alert().props.role, undefined);
assert.equal(find(n => n.type === "button"), undefined, "no close button: the toast itself dismisses");
const toastEl = () => find(n => String(n.props.class || "").includes("save-feedback"));
toastEl().props.onClick();
await settle();
assert.equal(status().text, "", "a click dismisses feedback");
props.message = "";
await settle();
props.message = "Saved.";
await settle();
assert.equal(status().text, "Saved.", "same success returns on next save");
props.error = "Failed.";
await settle();
assert.equal(alert().text, "Failed.");
assert.equal(alert().props.role, "alert");
assert.equal(status().text, "", "failure suppresses stale success");
props.error = "";
props.message = "";
await settle();
props.error = "Failed.";
await settle();
assert.equal(alert().text, "Failed.", "same failure returns on next save");
props.error = "";
await settle();
{
  // It closes itself; a resting pointer holds it open until it leaves.
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const pending = new Map();
  let ids = 0;
  globalThis.setTimeout = (fn, ms) => { pending.set(++ids, { fn, ms }); return ids; };
  globalThis.clearTimeout = (id) => pending.delete(id);
  const fire = () => { const all = [...pending.values()]; pending.clear(); all.forEach(t => t.fn()); };
  try {
    props.message = "Auto.";
    await settle();
    assert.equal(pending.size, 1, "a success schedules its own close");
    assert.ok([...pending.values()][0].ms >= 4000, "long enough to read");
    toastEl().props.onPointerenter();
    assert.equal(pending.size, 0, "hovering holds it open");
    toastEl().props.onPointerleave();
    assert.equal(pending.size, 1, "leaving restarts the clock");
    fire();
    await settle();
    assert.equal(status().text, "", "it closes by itself");
    props.message = "";
    props.error = "Broke.";
    await settle();
    assert.ok([...pending.values()][0].ms > 5000, "an error stays up longer than a success");
    fire();
    await settle();
    assert.equal(alert().text, "", "an error closes by itself too");
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
  props.error = "Failed.";
  await settle();
}
props.active = false;
await settle();
assert.equal(alert().text, "", "inactive page does not announce over a modal");
props.active = true;
props.error = "";
props.message = "<script>literal user text</script>";
await settle();
assert.equal(status().text, props.message, "message is text, never markup");
props.message = "Cancelled update";
app.unmount();
await settle();
assert.equal(root.children.length, 0);
console.log("Save feedback: persistent live regions, success/error, click dismissal, auto-close, repeats, modal suppression, literal text and cleanup passed.");
