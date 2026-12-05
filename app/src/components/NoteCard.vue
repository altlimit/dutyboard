<script setup>
// A note drawn as a sticky note: on the Notes page's canvas, where the page positions it and supplies a
// handle to move it by, and in the office's notes panel, where it sits in a grid.
import DutyLink from "./DutyLink.vue";
import { plain } from "../lib/markdown.js";

defineProps({
  note: { type: Object, required: true },
  projectId: { type: String, required: true },
  /** Picks one of four colours. */
  index: { type: Number, default: 0 },
  /** `canvas` is placed by its parent; `grid` fills its cell. */
  variant: { type: String, default: "grid" },
  canDelete: { type: Boolean, default: false },
  deleting: { type: Boolean, default: false },
  clearing: { type: Boolean, default: false },
  /** A review of the notes is under way, so a link cannot be cleared. */
  reviewing: { type: Boolean, default: false },
});
defineEmits(["delete", "clear"]);
// A busy button is aria-disabled, not disabled: a disabled control drops keyboard focus to the page,
// and nothing brings it back when a failed request lets the control work again.
</script>

<template>
  <article class="sticky" :data-note-id="note.id" :class="[`sticky--${index % 4}`, `sticky--${variant}`]">
    <div class="sticky__top">
      <slot name="handle" />
      <button v-if="canDelete" type="button" class="sticky__action sticky__delete" :aria-label="`Delete note ${note.title}`" :aria-disabled="deleting || undefined" @click="deleting || $emit('delete')">{{ deleting ? "Deleting…" : "Delete" }}</button>
    </div>
    <p v-if="note.from" class="sticky__from">
      Left by {{ note.from.name || "an agent" }} while working
      <DutyLink :project-id="projectId" :duty-id="note.from.duty_id">a duty</DutyLink>
    </p>
    <h2><DutyLink :project-id="projectId" :duty-id="note.id">{{ note.title }}</DutyLink></h2>
    <p class="sticky__body">{{ plain(note.brief) }}</p>
    <div class="sticky__footer"><span v-if="note.attachment_count">{{ note.attachment_count }} {{ note.attachment_count === 1 ? 'file' : 'files' }} · </span><DutyLink :project-id="projectId" :duty-id="note.id">Open note &amp; suggestions →</DutyLink>
      <div v-if="note.has_suggestions" class="sticky__links"><span>Linked</span><button type="button" class="sticky__action sticky__clear" :aria-label="`Clear suggestion link for ${note.title}`" :aria-disabled="reviewing || clearing || undefined" @click="reviewing || clearing || $emit('clear')">Clear link</button></div>
    </div>
  </article>
</template>

<style scoped>
.sticky { padding: 14px 18px 18px; box-sizing: border-box; border-radius: 3px 3px 20px 3px; background: #f5e8a6; color: #30291d; box-shadow: 2px 5px 12px #0003; display: flex; flex-direction: column; overflow: hidden; }
.sticky--1 { background: #cce7d1; }.sticky--2 { background: #f1cfce; }.sticky--3 { background: #ded5ef; }
.sticky--canvas { position: absolute; width: 274px; height: 274px; }
.sticky--grid { height: 100%; min-height: 240px; }
.sticky:focus-within { z-index: 4; }
.sticky a { color: inherit; }
.sticky h2 { font-size: 1.12rem; line-height: 1.35; margin: 6px 0 8px; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.sticky h2 a { text-decoration: none; }.sticky h2 a:hover { text-decoration: underline; }
.sticky__top { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 28px; }
.sticky__body { margin: 0; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 5; -webkit-box-orient: vertical; overflow: hidden; }
.sticky__links { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 4px; }
.sticky__action { color: inherit; background: transparent; border: 0; padding: 2px 4px; font-size: .8rem; text-decoration: underline; min-height: 28px; }
.sticky__action:hover:not([aria-disabled]) { color: #30291d; background: #30291d14; }
.sticky__action[aria-disabled] { opacity: .55; cursor: default; text-decoration: none; }
.sticky__action:focus-visible { outline: 2px solid #514a3b; outline-offset: 2px; }
.sticky__clear { padding-left: 0; font-size: inherit; }
.sticky__delete { margin-left: auto; }
.sticky__footer { margin-top: auto; padding-top: 12px; font-size: .8rem; }
.sticky__from { margin: 0; font-size: .78rem; color: #514a3b; }
@media (max-width: 700px) {
  .sticky--canvas { position: static; width: 100%; height: auto; min-height: 180px; padding: 20px; }
  .sticky--canvas .sticky__body { -webkit-line-clamp: 8; }
}
</style>
