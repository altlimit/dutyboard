<script setup>
import { computed, nextTick, onUpdated, ref } from "vue";
import AnswerCard from "./AnswerCard.vue";
import DutyCard from "./DutyCard.vue";
import SidePanel from "./SidePanel.vue";
import { until } from "../lib/duties.js";
import { buildingFloor, deskOf, levelLabel, roleTraits } from "../lib/team.js";
import { useClock } from "../lib/useClock.js";

const props = defineProps({
  boards: { type: Array, required: true },
  duties: { type: Array, required: true },
  activity: { type: Object, default: () => ({}) },
  next: { type: Object, default: () => ({}) },
  deskKey: { type: String, required: true },
  single: { type: Boolean, default: false },
});
const emit = defineEmits(["close", "answered", "open", "schedule"]);

const TRAY_LIMIT = 20;
const expanded = ref(false);
const tray = ref(null);
const panel = ref(null);
const questions = ref(null);
let questionControl = null;
const clock = useClock();
const floor = computed(() => buildingFloor({ boards: props.boards, duties: props.duties, activity: props.activity, next: props.next }));
const found = computed(() => deskOf(floor.value, props.deskKey));
const desk = computed(() => found.value?.desk);
const room = computed(() => found.value?.room);
const traits = computed(() => desk.value ? roleTraits(desk.value.role) : []);
const empty = computed(() => desk.value && !desk.value.asking.length && !desk.value.working.length && !desk.value.tray.length && !desk.value.onCall);
const shown = computed(() => expanded.value ? desk.value.tray : desk.value.tray.slice(0, TRAY_LIMIT));
const due = computed(() => desk.value?.onCall && `“${desk.value.onCall.title}” · ${until(desk.value.onCall.at, clock.value)}`);

async function showAll() {
  expanded.value = true;
  await nextTick();
  tray.value?.querySelectorAll("a")[TRAY_LIMIT]?.focus();
}

function rememberQuestionFocus(event) {
  questionControl = questions.value?.contains(event.target) ? event.target : null;
}

onUpdated(() => {
  // A live update or an answer can remove the card, including a button disabled by the write.
  if (questionControl && !questionControl.isConnected) {
    questionControl = null;
    if (document.activeElement === document.body) panel.value.focusClose();
  }
});
</script>

<template>
  <SidePanel ref="panel" :label="desk?.role.name || 'Desk'" @close="emit('close')" @focusin="rememberQuestionFocus">
    <p v-if="!desk" class="empty">This desk is not in the office now.</p>
    <div v-else class="stack">
      <div>
        <div v-if="desk.role.level || !single || traits.length" class="row">
          <span v-if="desk.role.level" class="badge">{{ levelLabel(desk.role.level) }}</span>
          <span v-if="!single" class="badge" :style="{ borderColor: room.color }">{{ room.board.name }}</span>
          <span v-for="trait in traits" :key="trait.key" class="badge" :title="trait.hint">{{ trait.label }}</span>
        </div>
        <p v-if="desk.role.summary" class="muted small desk-summary">{{ desk.role.summary }}</p>
      </div>

      <section v-if="desk.asking.length" ref="questions" class="desk-section">
        <h2>Waiting on you</h2>
        <AnswerCard v-for="duty in desk.asking" :key="duty.key" :duty="duty" lazy-options @answered="emit('answered', $event)" @open="emit('open', $event)" />
      </section>

      <section v-if="desk.working.length" class="desk-section">
        <h2>Working</h2>
        <DutyCard v-for="work in desk.working" :key="work.duty.key" :duty="work.duty" :project-id="room.board.project_id" :activity="work.activity" />
      </section>

      <section v-if="desk.onCall" class="desk-section">
        <h2>On call</h2>
        <button
          v-if="desk.onCall.schedule_id"
          type="button"
          class="link"
          @click="emit('schedule', { projectId: room.board.project_id, scheduleId: desk.onCall.schedule_id })"
        >{{ due }}</button>
        <span v-else class="muted">{{ due }}</span>
      </section>

      <section v-if="desk.tray.length" ref="tray" class="desk-section">
        <h2>In tray · {{ desk.tray.length }}</h2>
        <DutyCard v-for="duty in shown" :key="duty.key" :duty="duty" :project-id="room.board.project_id" />
        <button v-if="!expanded && desk.tray.length > TRAY_LIMIT" type="button" @click="showAll">Show all {{ desk.tray.length }}</button>
      </section>

      <p v-if="empty" class="empty">Nothing at this desk. {{ desk.role.name }} is on a break.</p>
    </div>
  </SidePanel>
</template>

<style scoped>
.desk-summary { margin: 0.4rem 0 0; overflow-wrap: anywhere; }
.desk-section { display: grid; gap: 0.5rem; min-width: 0; }
.desk-section h2 { margin: 0; font-size: 1rem; }
.desk-section button { justify-self: start; }
</style>
