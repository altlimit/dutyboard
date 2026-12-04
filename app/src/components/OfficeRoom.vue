<script setup>
// One room of the office beside the building: a short list of duties, each opening in the page's
// panel, with an empty line when there are none.
import { computed, nextTick, ref, useId, watch } from "vue";
import DutyLink from "./DutyLink.vue";

const props = defineProps({
  title: { type: String, required: true },
  sub: { type: String, default: "" },
  rows: { type: Array, required: true },
  shown: { type: Number, default: Infinity },
  empty: { type: String, default: "" },
  more: Boolean,
  loading: Boolean,
  tone: { type: String, default: "" },
});
const emit = defineEmits(["more"]);
const heading = useId();
const showAll = ref(false);
const visible = computed(() => (showAll.value ? props.rows : props.rows.slice(0, props.shown)));
const list = ref(null);
const actions = ref(null);
const emptyLine = ref(null);

// Keep keyboard focus in the room when its reveal button gives way to new links.
watch(() => visible.value.length, async (count, previous) => {
  if (count <= previous || !actions.value?.contains(document.activeElement)) return;
  await nextTick();
  if (document.activeElement === document.body || actions.value?.contains(document.activeElement)) {
    list.value?.children[previous]?.querySelector("a")?.focus();
  }
});

// A row can leave while focus is on it: an In tray report read in the panel, say. Focus then goes to
// the row that took its place, or the one before it, or the empty line — never back to the top of the
// page. Run before the list redraws, to see where focus was.
watch(visible, async () => {
  const focused = document.activeElement;
  if (!list.value?.contains(focused)) return;
  const index = [...list.value.children].indexOf(focused.closest("li"));
  await nextTick();
  if (document.activeElement === document.body) focusAt(index);
}, { flush: "pre" });

function focusAt(index) {
  const links = list.value ? list.value.querySelectorAll(":scope > li > a") : [];
  const next = links[Math.min(index, links.length - 1)];
  if (next) next.focus();
  else emptyLine.value?.focus();
}

/** Which row was last opened in the page's panel. Opening a report reads it and takes it out of the
 *  In tray, so when the panel closes the link that opened it may be gone. */
let opened = null;
/** For the page, when its panel closed and focus found nowhere to go: does nothing unless a row of
 *  this room opened it. */
function focusOpened() {
  if (opened === null) return;
  focusAt(opened);
  opened = null;
}
defineExpose({ focusOpened });
</script>

<template>
  <section class="room" :class="tone && `room--${tone}`" :aria-labelledby="heading">
    <h2 :id="heading" class="room__h">{{ title }} <span v-if="sub" class="room__sub">{{ sub }}</span></h2>
    <ul v-if="visible.length" ref="list" class="room__list">
      <li v-for="(row, index) in visible" :key="row.key">
        <DutyLink :project-id="row.projectId" :duty-id="row.dutyId" @click="opened = index">{{ row.title }}</DutyLink>
        <span v-if="row.board" class="room__board" :style="{ '--board-color': row.board.color }">{{ row.board.name }}</span>
        <span v-if="row.note" class="room__note" :class="row.noteTone && `room__note--${row.noteTone}`">{{ row.note }}</span>
      </li>
    </ul>
    <p v-else-if="empty" ref="emptyLine" class="room__empty" tabindex="-1">{{ empty }}</p>
    <div v-if="(!showAll && rows.length > shown) || more || loading" ref="actions" class="room__actions">
      <button v-if="!showAll && rows.length > shown" type="button" class="link small" @click="showAll = true">Show all {{ rows.length }}</button>
      <button v-if="more || loading" type="button" class="link small" :aria-disabled="loading" @click="emit('more')">
        {{ loading ? "Loading…" : "Show more" }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.room { border: 2px solid var(--border); border-radius: 4px; background: var(--surface); padding: 0.7rem 0.8rem; min-width: 0; }
.room--you { border-color: var(--warn); }
.room--done { border-color: var(--ok); }
.room--fail { border-color: var(--danger); }
.room__h { margin: 0 0 0.35rem; font-family: var(--mono); font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.02em; }
.room__sub { text-transform: none; letter-spacing: 0; font-weight: 500; color: var(--text-dim); font-size: 0.78rem; margin-left: 0.3rem; }
.room__list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.4rem; font-size: 0.88rem; }
.room__list li { min-width: 0; }
.room__list a { color: var(--text); font-weight: 550; overflow-wrap: anywhere; }
.room__board { display: inline-block; margin-inline-start: 0.4rem; padding: 0 0.35rem; border-inline-start: 3px solid var(--board-color); background: var(--surface-2); color: var(--text-dim); font-size: 0.75rem; overflow-wrap: anywhere; }
.room__note { font-size: 0.78rem; color: var(--text-dim); display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.room__note--back { color: var(--warn); }
.room__note--fail { color: var(--danger); }
.room__empty { margin: 0; font-size: 0.85rem; color: var(--text-dim); }
.room__actions { margin-top: 0.4rem; }
.room__actions button[aria-disabled="true"] { color: var(--text-dim); cursor: wait; }
</style>
