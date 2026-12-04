<script setup>
import { nextTick, ref, watch } from "vue";
import DutyLink from "./DutyLink.vue";
import { ago } from "../lib/duties.js";
import { plain } from "../lib/markdown.js";
import { CHILD_COPY } from "../lib/delivery.js";

const props = defineProps({
  projectId: { type: String, required: true },
  query: { type: String, required: true },
  hits: { type: Array, required: true },
  reindexing: { type: Boolean, required: true },
  reindexed: { type: Number, required: true },
  inPanel: Boolean,
});
const emit = defineEmits(["clear", "reindex"]);
const back = ref(null);
const list = ref(null);

// A write can remove the hit after the drawer has already returned focus to it.
watch(() => props.hits, async () => {
  if (!list.value?.contains(document.activeElement)) return;
  await nextTick();
  if (document.activeElement === document.body) back.value?.focus({ preventScroll: true });
});
</script>

<template>
  <section class="stack" :class="inPanel ? 'finished-hits--panel' : 'panel'" aria-labelledby="hits-h">
    <div class="panel__head">
      <h2 id="hits-h">
        {{ hits.length }} finished {{ hits.length === 1 ? "duty" : "duties" }} matching
        <span class="mono">{{ query }}</span>
      </h2>
      <button ref="back" type="button" @click="emit('clear')">{{ inPanel ? "Back to the office" : "Back to the board" }}</button>
    </div>
    <div v-if="!hits.length" class="stack">
      <p class="muted small" style="margin: 0">
        Nothing. Only finished duties are searchable, and one that has just finished takes a
        moment to appear.
      </p>
      <p v-if="reindexed" class="muted small" style="margin: 0">
        Indexed {{ reindexed }} finished {{ reindexed === 1 ? "duty" : "duties" }}. If this is
        still empty, nothing on this board matches.
      </p>
      <p v-else class="small" style="margin: 0">
        Work finished before search was turned on is not in the index yet.
        <button type="button" class="link" :disabled="reindexing" @click="emit('reindex')">
          {{ reindexing ? "Indexing…" : "Index this board's finished duties" }}
        </button>
      </p>
    </div>
    <ul v-else ref="list" class="hits" :class="{ 'hits--wide': !inPanel }">
      <li v-for="h in hits" :key="h.duty_id">
        <DutyLink class="boardcard" :project-id="projectId" :duty-id="h.duty_id">
          <strong>{{ h.title }}</strong>
          <span class="chips">
            <span class="badge" :class="h.status === 'failed' ? 'badge--immediate_blocker' : ''">{{ h.status }}</span>
            <span v-if="h.delivery === 'child'" class="badge" :title="CHILD_COPY">delivery child · never deployed alone</span>
            <span v-else-if="h.delivery === 'parent'" class="badge" title="Delivered its children's combined work once">delivery parent</span>
            <span v-if="h.agent_id" :class="inPanel ? 'hit-agent' : 'nowrap'">{{ h.agent_id }}</span>
            <span v-if="h.finished_at" class="nowrap">{{ ago(h.finished_at) }}</span>
          </span>
          <span v-if="h.outcome_summary" class="duty__ask" style="border-left-color: var(--ok)">
            {{ plain(h.outcome_summary) }}
          </span>
        </DutyLink>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.finished-hits--panel .panel__head h2 { min-width: 0; overflow-wrap: anywhere; }
.finished-hits--panel .boardcard > strong,
.hit-agent { overflow-wrap: anywhere; }

/* Search results are not board cards, even though they look like them. A card on the board
   is a glance — three lines of question and stop, because a tall card pushes a column off
   the screen. A result is the opposite: the outcome summary IS the answer you searched for,
   so it is shown whole, and the cards are as wide as the panel rather than as wide as a
   column. */
.hits { list-style: none; margin-inline: 0; margin-bottom: 0; padding: 0; display: grid; gap: 0.6rem; }
@media (min-width: 60rem) {
  .hits--wide { grid-template-columns: repeat(auto-fill, minmax(24rem, 1fr)); }
}
.hits .duty__ask {
  display: block;
  -webkit-line-clamp: none;
  overflow: visible;
  font-size: 0.88rem;
}
</style>
