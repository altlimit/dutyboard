<script setup>
import BoardNav from "../components/BoardNav.vue";
import DutyDrawer from "../components/DutyDrawer.vue";
import DutyLink from "../components/DutyLink.vue";
import NoteCard from "../components/NoteCard.vue";
import NoteForm from "../components/NoteForm.vue";
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import { useDutyPanel } from "../lib/useDutyPanel.js";
import { useBoardNotes, useNoteComposer, useNoteFocus } from "../lib/useBoardNotes.js";
import { api, subscribeLive } from "../lib/altengine.js";
import { notesReviewEvery, statusLabel } from "../lib/duties.js";

const props = defineProps({ projectId: { type: String, required: true } });
const board = ref(null), isOwner = ref(false);
const notice = ref(""), busy = ref(false);
const showForm = ref(false);
const dragging = ref(null), moving = ref(new Set());
const scroller = ref(null), addButton = ref(null);
let socket, timer, generation = 0;
const { notes, review, loading, loaded, readError, error, clearing, removing, load, reset, clearLink, remove } =
  useBoardNotes(() => props.projectId, { canApply: () => !dragging.value && !moving.value.size });
const composer = useNoteComposer(() => props.projectId);
const { focusin, focusout } = useNoteFocus(scroller, addButton, () => [notes.value, removing.value.size, clearing.value.size]);
// A note, or the duty an agent left it from, read and edited in a panel over the board (useDutyPanel).
const { reading, closeDuty } = useDutyPanel({ projectId: computed(() => props.projectId) });
/** Adding a note opens a panel over the board, focused on its title; the stickies stay put. */
async function openForm() {
  showForm.value = true;
  await nextTick();
  document.getElementById("note-title")?.focus();
}
const eligible = computed(() => notes.value.filter(n => !n.has_suggestions));
/** How often the board reviews new notes by itself, under its Notes setting; 0 when only people ask. */
const autoHours = computed(() => board.value?.profile?.notes?.auto_suggest_hours || 0);
const position = (n, i) => n.note_position || { x: 24 + (i % 3) * 300, y: 24 + Math.floor(i / 3) * 300 };
const canvasSize = computed(() => ({
  width: `${Math.max(920, ...notes.value.map((n, i) => position(n, i).x + 300))}px`,
  height: `${Math.max(560, ...notes.value.map((n, i) => position(n, i).y + 300))}px`,
}));
function cardStyle(n, i) { const p = position(n, i); return { left: `${p.x}px`, top: `${p.y}px` }; }

function refreshSoon() { clearTimeout(timer); timer = setTimeout(load, 200); }
watch(() => props.projectId, async () => {
  const current = ++generation;
  socket?.close(); clearTimeout(timer);
  reset(); composer.reset();
  board.value = null; isOwner.value = false;
  notice.value = ""; showForm.value = false;
  dragging.value = null; moving.value = new Set();
  await load();
  try {
    const res = await api("/board/open", { project_id: props.projectId });
    if (current !== generation) return;
    board.value = res.project;
    isOwner.value = res.role === "owner";
    socket = subscribeLive({ projectId: props.projectId, mint: res.live }, refreshSoon);
  } catch (err) { if (current === generation) error.value = err.message; }
}, { immediate: true });
onUnmounted(() => { generation++; socket?.close(); clearTimeout(timer); });

async function add() {
  error.value = notice.value = "";
  if (await composer.save()) showForm.value = false;
}
async function suggest() {
  busy.value = true; error.value = notice.value = "";
  try {
    await api("/note/process", { project_id: props.projectId });
    notice.value = "Review requested. An agent will consider notes without linked suggestions together; suggested duties will wait in Needs you for approval.";
    await load();
  } catch (err) { error.value = err.message; }
  finally { busy.value = false; }
}
function startDrag(event, n, i) {
  if (event.button !== 0 || moving.value.has(n.id) || !matchMedia("(min-width: 701px)").matches) return;
  const before = { ...position(n, i) };
  dragging.value = { id: n.id, pointer: event.pointerId, x: event.clientX, y: event.clientY, before };
  event.currentTarget.setPointerCapture(event.pointerId);
}
function drag(event, n) {
  const d = dragging.value;
  if (!d || d.id !== n.id || event.pointerId !== d.pointer) return;
  n.note_position = { x: Math.round(Math.max(0, Math.min(10000, d.before.x + event.clientX - d.x))), y: Math.round(Math.max(0, Math.min(50000, d.before.y + event.clientY - d.y))) };
}
async function savePosition(n, before) {
  const current = generation;
  moving.value.add(n.id); error.value = "";
  try { await api("/note/move", { note_id: n.id, ...n.note_position }); }
  catch (err) { if (current === generation) { n.note_position = before; error.value = `Could not save this position: ${err.message}`; } }
  finally { if (current === generation) { moving.value.delete(n.id); refreshSoon(); } }
}
function drop(event, n, cancel = false) {
  const d = dragging.value;
  if (!d || d.id !== n.id || d.pointer !== event.pointerId) return;
  dragging.value = null;
  if (cancel) n.note_position = d.before;
  else if (n.note_position) savePosition(n, d.before);
}
function nudge(event, n, i) {
  const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (!arrows[event.key] || moving.value.has(n.id)) return;
  event.preventDefault();
  const before = { ...position(n, i) }, [x, y] = arrows[event.key], step = event.shiftKey ? 40 : 10;
  n.note_position = { x: Math.max(0, Math.min(10000, before.x + x * step)), y: Math.max(0, Math.min(50000, before.y + y * step)) };
  savePosition(n, before);
}
</script>

<template>
  <div class="wrap wrap--full stack notes-page">
    <BoardNav :project-id="projectId" :name="board?.name" active="notes" />
    <div class="row row--between">
      <div><h1>Notes</h1><p class="muted">Ideas, references and files for {{ board?.name || 'this board' }}.</p></div>
      <div class="row">
        <button @click="load" :disabled="loading">Refresh</button>
        <button ref="addButton" class="primary" @click="openForm" :disabled="composer.saving.value">Add note</button>
        <button v-if="eligible.length" @click="suggest()" :disabled="busy || composer.saving.value || !!review || !!clearing.size">{{ busy ? 'Requesting…' : 'Suggest duties' }}</button>
      </div>
    </div>
    <p v-if="autoHours" class="hint">The board also suggests duties from new notes by itself, {{ notesReviewEvery(autoHours) }}. <RouterLink :to="{ name: 'settings', params: { projectId }, query: { tab: 'notes' } }">Notes settings</RouterLink></p>
    <p v-if="notes.length" class="hint">Suggest duties reviews notes without a linked suggestion. Related notes can become one duty, which waits for your approval in Needs you. Clear a note’s link to include it again; existing duties and source history stay.</p>
    <p v-if="notes.length && !review" class="hint">{{ eligible.length ? `${eligible.length} ${eligible.length === 1 ? 'note ready' : 'notes ready'} for suggestions.` : 'All notes have linked suggestions. Add a note or clear a link to suggest again.' }}</p>
    <p v-if="notes.length && review" class="notice"><DutyLink :project-id="projectId" :duty-id="review.id">{{ review.title }}</DutyLink> · {{ statusLabel(review.status) }}. Notes added now will be included in the next review.</p>
    <p v-if="error || readError" class="notice notice--error" role="alert">{{ error || readError }}</p>
    <p v-if="composer.warning.value" class="notice notice--warn" role="status">{{ composer.warning.value }}</p>
    <p v-if="notes.length && notice && review" class="notice" role="status">{{ notice }}</p>
    <NoteForm v-if="showForm" :composer="composer" @save="add" @cancel="showForm = false" />
    <DutyDrawer v-if="reading" :key="reading.dutyId" :project-id="reading.projectId" :duty-id="reading.dutyId" @close="closeDuty" />
    <p v-if="loading" role="status">Loading notes…</p>
    <div v-else-if="loaded && !notes.length" class="panel empty">Your notes board is empty. Add an idea, reference or file to get started.</div>
    <template v-else-if="notes.length">
      <p class="hint drag-hint">Drag a card by its handle to arrange it. You can also focus the handle and use arrow keys; hold Shift for larger steps. Positions are saved for everyone on the board.</p>
      <div ref="scroller" class="notes-scroll" aria-label="Notes board" @focusin="focusin" @focusout="focusout">
        <div class="notes-canvas" :style="canvasSize">
          <NoteCard
            v-for="(n, i) in notes"
            :key="n.id"
            :note="n"
            :index="i"
            variant="canvas"
            :project-id="projectId"
            :can-delete="isOwner"
            :deleting="removing.has(n.id)"
            :clearing="clearing.has(n.id)"
            :reviewing="!!review"
            :class="{ 'sticky--moving': dragging?.id === n.id }"
            :style="cardStyle(n, i)"
            @delete="remove(n)"
            @clear="clearLink(n)"
          >
            <template #handle>
              <button class="sticky__handle" :aria-disabled="moving.has(n.id) || undefined" :aria-label="`Move ${n.title}. Use arrow keys to arrange.`" @pointerdown="startDrag($event, n, i)" @pointermove="drag($event, n)" @pointerup="drop($event, n)" @pointercancel="drop($event, n, true)" @keydown="nudge($event, n, i)"><span aria-hidden="true">⠿</span></button>
            </template>
          </NoteCard>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.notes-scroll { overflow: auto; max-height: 78vh; border: 1px solid var(--border); border-radius: 12px; background-color: var(--bg); background-image: radial-gradient(var(--border) 1px, transparent 1px); background-size: 20px 20px; }
.notes-canvas { position: relative; }
.sticky--moving { z-index: 5; box-shadow: 3px 10px 20px #0005; }
.sticky__handle { background: transparent; color: #514a3b; border: 0; padding: 0; width: 32px; min-height: 28px; cursor: grab; touch-action: none; font-size: 1.1rem; }
.sticky__handle:hover:not(:disabled), .sticky__handle:active { background: #30291d14; color: #30291d; }
.sticky__handle:active { cursor: grabbing; }.sticky__handle:focus-visible { outline: 2px solid #514a3b; outline-offset: 2px; }
@media (max-width: 700px) {
  .drag-hint, .sticky__handle { display: none; }
  .notes-scroll { overflow: visible; max-height: none; background: none; border: 0; }
  .notes-canvas { width: 100% !important; height: auto !important; display: flex; flex-direction: column; gap: 16px; }
}
</style>
