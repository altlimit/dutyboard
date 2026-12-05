<script setup>
// The panel that adds a note, over whichever page asked for it. The draft lives in `composer`
// (useNoteComposer), owned by that page, so closing the panel while a save is under way does not lose it.
import SidePanel from "./SidePanel.vue";

defineProps({ composer: { type: Object, required: true } });
defineEmits(["save", "cancel"]);
// Text fields are read-only and buttons aria-disabled while saving: disabling the control in hand drops
// keyboard focus to the page. A second submit is refused by the composer.
</script>

<template>
  <SidePanel label="New note" @close="$emit('cancel')">
    <form class="stack" @submit.prevent="$emit('save')" @paste="composer.paste">
      <div class="field"><label for="note-title">Title</label><input id="note-title" v-model="composer.title.value" autofocus required maxlength="200" :readonly="composer.saving.value" /></div>
      <div class="field"><label for="note-body">Note</label><textarea id="note-body" v-model="composer.brief.value" maxlength="4000" :required="!composer.files.value.length" :readonly="composer.saving.value" placeholder="An idea, a question, or something the board should know…"></textarea></div>
      <div class="field"><label for="note-files">Files (optional)</label><input id="note-files" type="file" multiple @change="composer.pick" :disabled="composer.saving.value" /></div>
      <ul v-if="composer.files.value.length"><li v-for="(file, i) in composer.files.value" :key="i">{{ file.name }} <button type="button" class="link" @click="composer.saving.value || composer.files.value.splice(i, 1)" :aria-disabled="composer.saving.value || undefined">Remove</button></li></ul>
      <p class="hint">You can also paste files here. Saving a note does not start work.</p>
      <p v-if="composer.upload.value" role="status">Uploading {{ composer.upload.value }}…</p>
      <p v-if="composer.error.value" class="notice notice--error" role="alert">{{ composer.error.value }}</p>
      <div class="row"><button class="primary" :aria-disabled="composer.saving.value || undefined" :disabled="!composer.title.value.trim() || (!composer.brief.value.trim() && !composer.files.value.length)">{{ composer.saving.value ? 'Saving…' : 'Save note' }}</button><button type="button" :aria-disabled="composer.saving.value || undefined" @click="composer.saving.value || $emit('cancel')">Cancel</button></div>
    </form>
  </SidePanel>
</template>

<style scoped>
button[aria-disabled="true"] { opacity: 0.55; cursor: not-allowed; }
</style>
