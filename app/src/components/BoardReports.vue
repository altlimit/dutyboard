<script setup>
// One board's unread reports: a heading with the count and "Mark all read", and the list. The page
// reads them (`useBoardReports`) and says where they sit — the Board's drawer, the Office's In tray —
// so this draws what they share, and passes on the list's focus handling for the page's panel.
import { nextTick, ref, useId } from "vue";
import UnreadReports from "./UnreadReports.vue";

defineProps({
  // What `useBoardReports` answers; `reports` is null until the first read.
  reports: { type: Array, default: null },
  total: { type: Number, default: 0 },
  error: { type: String, default: "" },
  markingAll: Boolean,
  markAllError: { type: String, default: "" },
  title: { type: String, default: "In tray" },
});
const emit = defineEmits(["read-all"]);
const heading = useId();
const list = ref(null);

/** After "Mark all read" took the list, which the page empties when the write has gone through. */
async function focusEmpty() {
  await nextTick();
  list.value?.focusEmpty();
}
defineExpose({ focusEmpty, focusOpened: () => list.value?.focusOpened() });
</script>

<template>
  <section class="board-reports" :aria-labelledby="heading">
    <div class="panel__head">
      <h2 :id="heading">{{ title }} <span v-if="total" class="badge badge--done">{{ total }}</span></h2>
      <button
        v-if="total || (reports && reports.length)"
        type="button"
        class="link small"
        :aria-disabled="markingAll || undefined"
        @click="emit('read-all')"
      >{{ markingAll ? "Marking…" : "Mark all read" }}</button>
    </div>
    <p v-if="markAllError" class="notice notice--error" role="alert">{{ markAllError }}</p>
    <UnreadReports ref="list" :reports="reports" :error="error" />
    <p v-if="reports && total > reports.length" class="feed__more">{{ total - reports.length }} more — they show here as you read these.</p>
  </section>
</template>

<style scoped>
.board-reports { min-width: 0; }
</style>
