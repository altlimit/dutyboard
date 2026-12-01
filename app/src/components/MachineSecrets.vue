<script setup>
// Every MCP secret one machine's boards name, and whether the machine has its value, set from here.
//
// A value typed here is encrypted in the browser to a key only that machine holds, and only the
// ciphertext is sent: the board that carries it to the machine cannot read it, and neither can anyone
// else on a board. That is what makes it safe to type an API token into a web page at all. The same
// secrets can still be set on the machine itself, with `dutyboard --mcp-secrets`.
import { computed, nextTick, ref } from "vue";
import { api } from "../lib/altengine.js";
import { secretKey, secretKind, secretValue, sendBlocker, sendSecrets, DEFAULT_SCHEME } from "../lib/secrets.js";
import SecretField from "./SecretField.vue";

const props = defineProps({
  machine: { type: Object, required: true },
  secrets: { type: Array, required: true }, // the missing ones: [{ board, server, name, header, note }]
  stored: { type: Array, default: () => [] }, // the ones it already has, the same shape, to replace
  storing: { type: Boolean, default: false }, // a request is already carrying values there
  disabled: { type: Boolean, default: false },
});
const emit = defineEmits(["requested"]);

const open = ref({}); // key → the row's field is showing
const values = ref({}); // key → what is typed
const schemes = ref({}); // key → an Authorization header's scheme
const sending = ref(false);
const error = ref("");

const fieldId = (s) => `secret-${props.machine.machine_id}-${secretKey(s)}`;
const all = computed(() => [...props.secrets.map((s) => ({ ...s, set: false })), ...props.stored.map((s) => ({ ...s, set: true }))]);
const groups = computed(() => {
  const out = [];
  for (const s of all.value) {
    let group = out.find((g) => g.board === s.board && g.server === s.server);
    if (!group) out.push((group = { board: s.board, server: s.server, note: s.note, secrets: [] }));
    group.secrets.push(s);
  }
  return out;
});
const filled = computed(() => all.value.filter((s) => open.value[secretKey(s)] && (values.value[secretKey(s)] || "").trim()));
const anyOpen = computed(() => Object.values(open.value).some(Boolean));

const blocker = computed(() => sendBlocker(props.machine));
const locked = computed(() => props.disabled || props.storing || sending.value || !!blocker.value);

function toggle(s) {
  const key = secretKey(s);
  if (open.value[key]) {
    // Closing a row forgets what was typed in it.
    open.value = { ...open.value, [key]: false };
    values.value = { ...values.value, [key]: "" };
    return;
  }
  open.value = { ...open.value, [key]: true };
  nextTick(() => document.getElementById(fieldId(s))?.focus());
}

function closeAll() {
  open.value = {};
  values.value = {};
  schemes.value = {};
}

async function send() {
  if (!filled.value.length || locked.value) return;
  sending.value = true;
  error.value = "";
  try {
    const payload = filled.value.map((s) => ({
      board: s.board,
      server: s.server,
      name: s.name,
      value: secretValue(s, values.value[secretKey(s)], schemes.value[secretKey(s)] ?? DEFAULT_SCHEME),
    }));
    const request = await sendSecrets(api, props.machine, payload);
    // Out of this page's memory as soon as they are on their way.
    closeAll();
    emit("requested", request);
  } catch (err) {
    error.value = err.message;
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <form class="stack" autocomplete="off" @submit.prevent="send">
    <p class="small" style="margin: 0">
      <strong>{{ stored.length }} of {{ all.length }} set</strong> on {{ machine.name }}.
      Each value is encrypted in this browser for {{ machine.name }} alone before it is sent; DutyBoard carries it there and cannot read it.
    </p>
    <p v-if="blocker" class="small muted" style="margin: 0">
      {{ blocker.reason }} <code v-if="blocker.fix" class="mono">{{ blocker.fix }}</code><template v-if="blocker.fix"> there.</template>
    </p>
    <p v-else-if="machine.remote_setup === 'ask'" class="small muted" style="margin: 0">
      Someone at {{ machine.name }} accepts what is sent by running <code class="mono">dutyboard</code> there.
    </p>
    <p v-if="storing" class="small" role="status" style="margin: 0">Storing them on {{ machine.name }}…</p>
    <p v-if="error" class="notice notice--error small" role="alert" style="margin: 0">{{ error }}</p>

    <section v-for="g in groups" :key="`${g.board}/${g.server}`" class="secretgroup" :aria-labelledby="`sg-${machine.machine_id}-${g.board}-${g.server}`">
      <h3 :id="`sg-${machine.machine_id}-${g.board}-${g.server}`" class="secretgroup__head">
        {{ g.board }} — MCP server <span class="mono">{{ g.server }}</span>
      </h3>
      <p v-if="g.note" class="hint" style="margin: 0 0 0.3rem">{{ g.note }}</p>
      <ul class="secretrows">
        <li v-for="s in g.secrets" :key="secretKey(s)" class="secretrow">
          <div class="secretrow__line">
            <span class="secretdot" :class="s.set ? 'secretdot--set' : 'secretdot--missing'">{{ s.set ? "set" : "missing" }}</span>
            <span class="secretrow__what">
              <span class="mono">{{ s.name }}</span>
              <span class="small muted">{{ secretKind(s) }}</span>
            </span>
            <button type="button" class="secretrow__act" :disabled="locked" :aria-expanded="!!open[secretKey(s)]" @click="toggle(s)">
              {{ open[secretKey(s)] ? "Cancel" : s.set ? "Replace" : "Set" }}<span class="sr-only">&nbsp;{{ s.name }}</span>
            </button>
          </div>
          <SecretField
            v-if="open[secretKey(s)]"
            :id="fieldId(s)"
            v-model="values[secretKey(s)]"
            v-model:scheme="schemes[secretKey(s)]"
            :secret="s"
            :label="`${s.set ? 'New value' : 'Value'} for ${s.name}, ${g.board} ${g.server}`"
          />
        </li>
      </ul>
    </section>

    <div v-if="anyOpen" class="row">
      <button class="primary" type="submit" :disabled="locked || !filled.length">
        {{ sending ? "Encrypting…" : `Send ${filled.length || ""} to ${machine.name}` }}
      </button>
      <button type="button" :disabled="sending" @click="closeAll">Cancel</button>
      <span class="small muted">Only what you fill in is sent; the rest stays as it is.</span>
    </div>
  </form>
</template>

<style scoped>
.secretgroup { border: 1px solid var(--border); border-radius: var(--radius); padding: 0.7rem 0.8rem; background: var(--surface); }
.secretgroup__head { margin: 0 0 0.3rem; font-size: 0.95rem; font-weight: 600; overflow-wrap: anywhere; }
.secretrows { list-style: none; margin: 0; padding: 0; display: grid; }
.secretrow { display: grid; gap: 0.4rem; padding: 0.45rem 0; }
.secretrow + .secretrow { border-top: 1px solid var(--border); }
/* Dot, name, button: the dot and the button keep their size so a column of rows lines up. */
.secretrow__line { display: grid; grid-template-columns: 4.6rem minmax(0, 1fr) auto; align-items: center; gap: 0.6rem; }
.secretrow__what { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 0.5rem; min-width: 0; overflow-wrap: anywhere; }
.secretrow__act { min-width: 5.5rem; }
</style>
