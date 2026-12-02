<script setup>
// Where one of a board's MCP secrets stands on each of the person's own machines that work the board,
// with Set or Replace right there. Sent through the same sealed path as the Machines page
// (lib/secrets.js); the page that shows this follows the request until the machine has stored it.
//
// It sits inside the board's settings form, so it has no form of its own: Enter in its field sends
// to the machine rather than saving the board.
import { computed, nextTick, ref } from "vue";
import { api } from "../lib/altengine.js";
import { DEFAULT_SCHEME, machineSecrets, secretState, secretValue, sendBlocker, sendSecrets, storingRequest } from "../lib/secrets.js";
import SecretField from "./SecretField.vue";

const props = defineProps({
  board: { type: String, required: true },
  server: { type: String, required: true },
  name: { type: String, required: true },
  header: { type: Boolean, default: false }, // a URL server's: sent as a header
  machines: { type: Array, required: true }, // the person's own machines that work this board
  saved: { type: Boolean, default: true }, // false: only in the unsaved draft, so no machine can take it
  sent: { type: Object, default: () => ({}) }, // machine_id → a request sent from this page, still followed
});
const emit = defineEmits(["requested", "check"]);

const open = ref(""); // the machine_id whose field is showing
const value = ref("");
const scheme = ref(DEFAULT_SCHEME);
const sending = ref(false);
const error = ref("");

const idFor = (m) => `secretm-${m.machine_id}-${props.board}-${props.server}-${props.name}`;
const rows = computed(() =>
  props.machines.map((m) => {
    const state = secretState(m, props.board, props.server, props.name);
    const settable = state === "set" || state === "missing";
    return { m, state, settable, storing: !!(props.sent[m.machine_id] || storingRequest(m)), blocker: settable ? sendBlocker(m) : null };
  }),
);
/** The secret as the machine reported it, for whether it is a header; the board's draft until it has. */
function secretOn(m) {
  const have = machineSecrets(m);
  const same = (s) => s.board === props.board && s.server === props.server && s.name === props.name;
  return (have && [...have.missing, ...have.stored].find(same)) || { name: props.name, header: props.header };
}
function label(r) {
  if (r.state === "set") return `${r.m.name}: set`;
  if (r.state === "missing") return `${r.m.name}: missing`;
  if (r.state === "unseen") return `waiting for ${r.m.name} to see it`;
  if (r.state === "old") return `${r.m.name}: too old to report secrets — update dutyboard there`;
  return `${r.m.name} has not reported yet`;
}

function toggle(m) {
  value.value = "";
  scheme.value = DEFAULT_SCHEME;
  error.value = "";
  if (open.value === m.machine_id) {
    open.value = "";
    return;
  }
  open.value = m.machine_id;
  nextTick(() => document.getElementById(idFor(m))?.focus());
}

async function send(m) {
  if (!value.value.trim() || sending.value) return;
  sending.value = true;
  error.value = "";
  try {
    const payload = [{ board: props.board, server: props.server, name: props.name, value: secretValue(secretOn(m), value.value, scheme.value) }];
    const request = await sendSecrets(api, m, payload);
    // Out of this page's memory as soon as it is on its way.
    value.value = "";
    open.value = "";
    emit("requested", m, request);
  } catch (err) {
    error.value = err.message;
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <div class="secretmachines">
    <p v-if="!saved" class="small muted" style="margin: 0">Save the board, then set its value on your machines here.</p>
    <p v-else-if="!machines.length" class="small muted" style="margin: 0">None of your machines works this board.</p>
    <ul v-else class="secretmachines__list">
      <li v-for="r in rows" :key="r.m.machine_id">
        <div class="secretmachines__line">
          <span class="secretdot" :class="{ 'secretdot--set': r.state === 'set', 'secretdot--missing': r.state === 'missing' }">{{ label(r) }}</span>
          <span v-if="r.storing" class="small" role="status">storing it…</span>
          <button
            v-else-if="r.settable && !r.blocker"
            type="button"
            class="link small"
            :aria-expanded="open === r.m.machine_id"
            @click="toggle(r.m)"
          >
            {{ open === r.m.machine_id ? "Cancel" : r.state === "set" ? "Replace" : "Set" }}<span class="sr-only">&nbsp;{{ name }} on {{ r.m.name }}</span>
          </button>
          <button v-else-if="r.state === 'unseen' && r.m.online" type="button" class="link small" @click="emit('check', r.m)">
            Ask it to look now<span class="sr-only"> ({{ r.m.name }})</span>
          </button>
        </div>
        <p v-if="r.blocker && !r.storing" class="small muted" style="margin: 0.15rem 0 0">
          {{ r.blocker.reason }} <code v-if="r.blocker.fix" class="mono">{{ r.blocker.fix }}</code><template v-if="r.blocker.fix"> there.</template>
        </p>
        <p v-else-if="r.m.remote_setup === 'ask' && open === r.m.machine_id" class="small muted" style="margin: 0.15rem 0 0">
          Someone at {{ r.m.name }} accepts it by running <code class="mono">dutyboard</code> there.
        </p>
        <div v-if="open === r.m.machine_id && !r.blocker && !r.storing" class="secretmachines__set" @keydown.enter.prevent="send(r.m)">
          <SecretField :id="idFor(r.m)" v-model="value" v-model:scheme="scheme" :secret="secretOn(r.m)" :label="`${r.state === 'set' ? 'New value' : 'Value'} for ${name} on ${r.m.name}`" />
          <p v-if="error" class="notice notice--error small" role="alert" style="margin: 0">{{ error }}</p>
          <div class="row">
            <button type="button" class="primary" :disabled="sending || !value.trim()" @click="send(r.m)">
              {{ sending ? "Encrypting…" : `Send to ${r.m.name}` }}
            </button>
            <span class="small muted">Encrypted in this browser for {{ r.m.name }} alone.</span>
          </div>
        </div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.secretmachines { margin-top: 0.3rem; }
.secretmachines__list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.3rem; }
.secretmachines__line { display: flex; flex-wrap: wrap; align-items: center; gap: 0.2rem 0.7rem; }
.secretmachines__line .secretdot { overflow-wrap: anywhere; }
.secretmachines__set { display: grid; gap: 0.5rem; margin-top: 0.4rem; }
</style>
