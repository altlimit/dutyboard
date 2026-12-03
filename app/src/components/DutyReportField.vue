<script setup>
import { useId } from "vue";

defineProps({ disabled: Boolean });
const report = defineModel({ type: Boolean, required: true });
const hintId = useId();
</script>

<template>
  <div class="field">
    <label class="choice">
      <input v-model="report" type="checkbox" :disabled="disabled" :aria-describedby="hintId" />
      Its output is a report
    </label>
    <p :id="hintId" class="hint">When finished as a report, it waits unread for everyone on the board.</p>
  </div>
</template>
