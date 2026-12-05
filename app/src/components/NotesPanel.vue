<script setup>
// The board's notes in a panel over the office: every note as a sticky note, two to a row, with a way
// to add one and to delete one. Arranging them is the Notes page's.
//
// The draft being written is the page's (`composer`), so closing this panel does not lose it, nor the
// answer to a save still under way.
import { nextTick, onMounted, onUnmounted, ref } from "vue";
import NoteCard from "./NoteCard.vue";
import NoteForm from "./NoteForm.vue";
import SidePanel from "./SidePanel.vue";
import { useBoardNotes, useNoteFocus } from "../lib/useBoardNotes.js";

const props = defineProps({
  projectId: { type: String, required: true },
  composer: { type: Object, required: true },
  /** Only the board's owner can delete a note. */
  canDelete: { type: Boolean, default: false },
});
const emit = defineEmits(["close"]);

const { notes, review, loading, loaded, readError, error, clearing, removing, load, clearLink, remove } = useBoardNotes(() => props.projectId);
const showForm = ref(false);
const body = ref(null);
const addButton = ref(null);
const { focusin, focusout } = useNoteFocus(body, addButton, () => [notes.value, removing.value.size, clearing.value.size]);
let timer;

onMounted(load);
onUnmounted(() => clearTimeout(timer));
/** A live event on the board: read again shortly, once for a burst of them. */
function refreshSoon() {
  clearTimeout(timer);
  timer = setTimeout(load, 200);
}
defineExpose({ refreshSoon });

async function openForm() {
  showForm.value = true;
  await nextTick();
  document.getElementById("note-title")?.focus();
}
async function add() {
  if (await props.composer.save()) showForm.value = false;
}
</script>

<template>
  <SidePanel label="Notes" @close="emit('close')">
    <template #bar><button ref="addButton" type="button" class="primary" @click="openForm">Add note</button></template>
    <div ref="body" class="stack" @focusin="focusin" @focusout="focusout">
      <p v-if="readError" class="notice notice--error" role="alert">{{ readError }} <button type="button" class="link" @click="load">Try again</button></p>
      <p v-if="error" class="notice notice--error" role="alert">{{ error }}</p>
      <p v-if="composer.error.value && !showForm" class="notice notice--error" role="alert">Your note was not saved: {{ composer.error.value }} <button type="button" class="link" @click="openForm">Open the draft</button></p>
      <p v-if="composer.warning.value" class="notice notice--warn" role="status">{{ composer.warning.value }}</p>
      <p v-if="composer.saving.value && !showForm" class="muted" role="status">Saving your note…</p>
      <p v-if="loading" class="muted" role="status">Loading notes…</p>
      <p v-else-if="loaded && !notes.length" class="muted">Your notes board is empty. Add an idea, reference or file to get started.</p>
      <div v-if="notes.length" class="notes-grid">
        <NoteCard
          v-for="(n, i) in notes"
          :key="n.id"
          :note="n"
          :index="i"
          :project-id="projectId"
          :can-delete="canDelete"
          :deleting="removing.has(n.id)"
          :clearing="clearing.has(n.id)"
          :reviewing="!!review"
          @delete="remove(n)"
          @clear="clearLink(n)"
        />
      </div>
    </div>
  </SidePanel>
  <NoteForm v-if="showForm" :composer="composer" @save="add" @cancel="showForm = false" />
</template>

<style scoped>
.notes-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
@media (max-width: 700px) {
  .notes-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
