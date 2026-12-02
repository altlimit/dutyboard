<script setup>
import { ref } from "vue";

defineProps({ searching: Boolean });
const query = defineModel({ type: String, required: true });
const emit = defineEmits(["search"]);
const input = ref(null);

defineExpose({ focus: () => input.value?.focus({ preventScroll: true }) });
</script>

<template>
  <form class="board-search" role="search" @submit.prevent="emit('search')">
    <label class="sr-only" for="b-search">Search finished duties</label>
    <input
      id="b-search"
      ref="input"
      v-model="query"
      type="search"
      placeholder="Search finished work…"
      :disabled="searching"
    />
    <button type="submit" :disabled="searching || !query.trim()">{{ searching ? "…" : "Search" }}</button>
  </form>
</template>
