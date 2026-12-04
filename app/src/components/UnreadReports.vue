<script setup>
// Reports you have not read yet, each opening in the page's duty panel, with a "Mark read" beside it.
// The page reads the list (`unreadReports` in lib/reports.js) and draws the heading; this draws the
// items, and reading one here takes it off at once, before the page has read the list again.
import { computed, nextTick, ref, watch } from "vue";
import DutyLink from "./DutyLink.vue";
import { ago } from "../lib/duties.js";
import { plain } from "../lib/markdown.js";
import { markRead, removedIn } from "../lib/reports.js";

const props = defineProps({
  // Duties as `unreadReports` answers them, newest first; null until the first read answers.
  reports: { type: Array, default: null },
  // `{ project_id → name }`, to name each report's board. Left out on a page of one board.
  nameOf: { type: Object, default: null },
  // Why the last read failed. What was read before it stays shown.
  error: { type: String, default: "" },
});

const list = ref(null);
const empty = ref(null);
/** Finishes marked read here. A finish never comes back, so hiding one for good is safe. */
const hidden = ref(new Set());
const pending = ref(new Set());
const failure = ref("");

const shown = computed(() => (props.reports || []).filter((r) => !hidden.value.has(r.report_id)));
const files = (n) => `${n} ${n === 1 ? "file" : "files"}`;

async function read(report) {
  if (pending.value.has(report.report_id)) return;
  pending.value = new Set(pending.value).add(report.report_id);
  failure.value = "";
  try {
    await markRead([report.report_id]);
    hidden.value = new Set(hidden.value).add(report.report_id);
  } catch (err) {
    failure.value = `Could not mark “${report.title}” read: ${err.message}`;
  } finally {
    const still = new Set(pending.value);
    still.delete(report.report_id);
    pending.value = still;
  }
}

// A report can leave the list while focus is on it: its "Mark read" was pressed, or a re-read found it
// read elsewhere. Focus then goes to the report that took its place, or the one before it, or the
// empty list — never back to the top of the page. Run before the list redraws, to see where focus was.
watch(
  shown,
  async () => {
    const focused = document.activeElement;
    if (!list.value?.contains(focused)) return;
    const index = [...list.value.children].indexOf(focused.closest("li"));
    await nextTick();
    if (document.activeElement !== document.body) return;
    focusAt(index);
  },
  { flush: "pre" },
);

function focusAt(index) {
  const links = list.value ? list.value.querySelectorAll(":scope > li > a") : [];
  const next = links[Math.min(index, links.length - 1)];
  if (next) next.focus();
  else focusEmpty();
}

/** Where focus goes once nothing is left to read, after the page's "Mark all read" as well. */
function focusEmpty() {
  if (empty.value) empty.value.focus();
}

/** Which report was last opened in the page's panel. Opening it reads it, so when the panel closes
 *  the link that opened it may be gone, and the panel cannot give it focus back. */
let opened = 0;
/** For the page, when its panel closed and focus found nowhere to go. */
const focusOpened = () => focusAt(opened);
defineExpose({ focusEmpty, focusOpened });
</script>

<template>
  <p v-if="reports === null" class="feed__empty" :role="error ? 'alert' : 'status'">
    {{ error ? `Unread reports could not be read: ${error}` : "Loading…" }}
  </p>
  <template v-else>
    <ul v-if="shown.length" ref="list" class="feed">
      <li v-for="(r, index) in shown" :key="r.report_id" class="unread">
        <DutyLink class="feed__item unread__link" :project-id="r.project_id" :duty-id="r.key" @click="opened = index">
          <span class="duty__title">{{ r.title }}</span>
          <span class="duty__meta">
            <span v-if="nameOf" class="badge">{{ nameOf[r.project_id] || r.project_id }}</span>
            <span class="nowrap">finished {{ ago(r.finished_at) }}</span>
            <span v-if="r.attachment_count" class="nowrap">{{ files(r.attachment_count) }}</span>
            <span v-if="r.expires_at" class="nowrap">{{ removedIn(r.expires_at) }}</span>
          </span>
          <span v-if="r.outcome_summary" class="duty__ask duty__ask--done">{{ plain(r.outcome_summary) }}</span>
        </DutyLink>
        <button
          type="button"
          class="link small unread__read"
          :aria-label="`Mark read: ${r.title}`"
          :aria-disabled="pending.has(r.report_id) || undefined"
          @click="read(r)"
        >Mark read</button>
      </li>
    </ul>
    <p v-else ref="empty" class="feed__empty" tabindex="-1">No unread reports. A duty marked as a report lands here when it is done.</p>
    <p v-if="failure" class="notice notice--error" role="alert">{{ failure }}</p>
    <p v-else-if="error" class="feed__more" role="alert">These may be out of date: {{ error }}</p>
  </template>
</template>

<style scoped>
.unread { display: flex; gap: 0.75rem; align-items: flex-start; }
.unread__link { flex: 1 1 auto; min-width: 0; margin-inline-end: 0; }
.unread__read { flex: none; margin-top: 0.65rem; white-space: nowrap; }
.unread__read[aria-disabled="true"] { opacity: 0.55; cursor: progress; }
</style>
