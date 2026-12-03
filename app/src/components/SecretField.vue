<script setup>
// The field one secret's value is typed into. An Authorization header gets its scheme as a choice in
// front of the field, and a value pasted with the scheme on it is split, so the scheme is not sent twice
// (see lib/secrets.js). A board secret kept as a file (`as: "file"`) gets a text area and a file chosen
// on this computer, read here and never uploaded. The value is the caller's to clear once it is sent.
import { computed, ref } from "vue";
import { DEFAULT_SCHEME, SCHEMES, boardSecretValueError, isAuthHeader, splitScheme } from "../lib/secrets.js";

const props = defineProps({
  secret: { type: Object, required: true }, // { name, header } for an MCP secret, { name, as } for a board secret
  id: { type: String, required: true },
  label: { type: String, required: true }, // for screen readers: the row already names the secret
});
const value = defineModel({ type: String, default: "" });
const scheme = defineModel("scheme", { type: String, default: DEFAULT_SCHEME });

const auth = computed(() => isAuthHeader(props.secret));
const file = computed(() => props.secret.as === "file");
/** A board secret's limits, said as soon as something is typed that a machine would refuse. */
// No `maxlength` on a board secret's field: it would cut a pasted value short without a word (and it
// counts UTF-16 units, not characters), so the machine would store a credential that is not the one given.
const problem = computed(() => (props.secret.as && value.value ? boardSecretValueError(props.secret.as, value.value) : ""));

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

// A file's bytes are read here and decoded strictly: a machine keeps text only, and a binary file
// decoded loosely would arrive as something other than what is on disk.
const MAX_FILE_BYTES = 16384 * 4; // 16384 characters of up to four bytes each
const read = ref(""); // what was read, said once
const readError = ref("");
function pick(event) {
  const input = event.target;
  const chosen = input.files && input.files[0];
  input.value = ""; // the page keeps no hold on the file once it is read
  read.value = "";
  readError.value = "";
  if (!chosen) return;
  if (chosen.size > MAX_FILE_BYTES) {
    readError.value = `${chosen.name} is too large: a file secret holds at most 16384 characters.`;
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(reader.result);
      value.value = text;
      read.value = `Read ${chosen.name}: ${[...text].length} characters.`;
    } catch {
      readError.value = `${chosen.name} is not text. Only text files can be kept.`;
    }
  };
  reader.onerror = () => (readError.value = `${chosen.name} could not be read.`);
  reader.readAsArrayBuffer(chosen);
}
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
    <template v-else-if="file">
      <label class="sr-only" :for="id">{{ label }}</label>
      <textarea
        :id="id"
        v-model="value"
        rows="4"
        autocomplete="off"
        spellcheck="false"
        class="mono secretfield__file"
        placeholder="Paste the file's contents, or choose the file"
        :aria-invalid="problem ? 'true' : undefined"
        :aria-describedby="`${id}-hint`"
      />
      <div class="row secretfield__pick">
        <input :id="`${id}-file`" class="sr-only" type="file" @change="pick" />
        <label class="btn" :for="`${id}-file`">Choose a file<span class="sr-only">&nbsp;for {{ secret.name }}</span></label>
        <span v-if="read" class="small muted" role="status">{{ read }}</span>
      </div>
      <p v-if="readError" class="small secretfield__error" role="alert">{{ readError }}</p>
    </template>
    <template v-else>
      <label class="sr-only" :for="id">{{ label }}</label>
      <input
        :id="id"
        v-model="value"
        type="password"
        autocomplete="off"
        spellcheck="false"
        :maxlength="secret.as ? undefined : 8192"
        class="mono"
        :aria-invalid="problem ? 'true' : undefined"
        :aria-describedby="secret.as ? `${id}-hint` : undefined"
      />
    </template>
    <p v-if="auth" :id="`${id}-sends`" class="hint" style="margin: 0.25rem 0 0">
      Sends <code class="mono">{{ secret.name }}: {{ scheme ? scheme + " " : "" }}{{ masked }}</code>
      <template v-if="!scheme"> — exactly what you type, so include the scheme if the server wants one.</template>
    </p>
    <p v-else-if="secret.as" :id="`${id}-hint`" class="hint" :class="{ secretfield__error: problem }" style="margin: 0.25rem 0 0">
      {{ problem || (file ? "8 to 16384 characters. Surrounding whitespace is kept and excluded from the minimum." : "8 to 8192 characters, one line.") }}
    </p>
  </div>
</template>

<style scoped>
.secretfield { min-width: 0; }
/* The scheme sits on the front of the field, one control to the eye. */
.secretfield__auth { display: flex; }
.secretfield__auth select { flex: none; width: auto; border-top-right-radius: 0; border-bottom-right-radius: 0; border-right: 0; background: var(--surface-2); }
.secretfield__auth input { flex: 1 1 auto; min-width: 0; border-top-left-radius: 0; border-bottom-left-radius: 0; }
/* Masked like a password field where the browser can, so a value on screen is not a value in a screenshot. */
.secretfield__file { -webkit-text-security: disc; resize: vertical; }
.secretfield__pick { margin-top: 0.4rem; }
.secretfield__error { color: var(--danger); margin: 0.25rem 0 0; }
</style>
