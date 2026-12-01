<script setup>
// The field one secret's value is typed into. An Authorization header gets its scheme as a choice in
// front of the field, and a value pasted with the scheme on it is split, so the scheme is not sent twice
// (see lib/secrets.js). The value is the caller's to clear once it is sent.
import { computed } from "vue";
import { DEFAULT_SCHEME, SCHEMES, isAuthHeader, splitScheme } from "../lib/secrets.js";

const props = defineProps({
  secret: { type: Object, required: true }, // { name, header }
  id: { type: String, required: true },
  label: { type: String, required: true }, // for screen readers: the row already names the secret
});
const value = defineModel({ type: String, default: "" });
const scheme = defineModel("scheme", { type: String, default: DEFAULT_SCHEME });

const auth = computed(() => isAuthHeader(props.secret));

function typed(event) {
  const split = auth.value && splitScheme(event.target.value);
  if (split) {
    scheme.value = split.scheme;
    value.value = split.value;
    event.target.value = split.value;
  } else value.value = event.target.value;
}
const masked = computed(() => {
  const v = value.value.trim();
  return v ? "•".repeat(Math.min(12, v.length)) : "…";
});
</script>

<template>
  <div class="secretfield">
    <div v-if="auth" class="secretfield__auth">
      <label class="sr-only" :for="`${id}-scheme`">Scheme for {{ secret.name }}</label>
      <select :id="`${id}-scheme`" v-model="scheme" class="mono">
        <option v-for="x in SCHEMES" :key="x" :value="x">{{ x }}</option>
        <option value="">No prefix</option>
      </select>
      <label class="sr-only" :for="id">{{ label }}</label>
      <input
        :id="id"
        :value="value"
        type="password"
        autocomplete="off"
        spellcheck="false"
        maxlength="8192"
        class="mono"
        :placeholder="scheme ? 'the token, without the word ' + scheme : 'the whole header value'"
        :aria-describedby="`${id}-sends`"
        @input="typed"
      />
    </div>
    <template v-else>
      <label class="sr-only" :for="id">{{ label }}</label>
      <input :id="id" v-model="value" type="password" autocomplete="off" spellcheck="false" maxlength="8192" class="mono" />
    </template>
    <p v-if="auth" :id="`${id}-sends`" class="hint" style="margin: 0.25rem 0 0">
      Sends <code class="mono">{{ secret.name }}: {{ scheme ? scheme + " " : "" }}{{ masked }}</code>
      <template v-if="!scheme"> — exactly what you type, so include the scheme if the server wants one.</template>
    </p>
  </div>
</template>

<style scoped>
.secretfield { min-width: 0; }
/* The scheme sits on the front of the field, one control to the eye. */
.secretfield__auth { display: flex; }
.secretfield__auth select { flex: none; width: auto; border-top-right-radius: 0; border-bottom-right-radius: 0; border-right: 0; background: var(--surface-2); }
.secretfield__auth input { flex: 1 1 auto; min-width: 0; border-top-left-radius: 0; border-bottom-left-radius: 0; }
</style>
