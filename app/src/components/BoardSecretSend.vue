<script setup>
// Set or replace one board secret on the person's own machines: the value once, the machines it goes
// to (every one that can take it, unless unticked), and one sealed `board_secrets` request per machine,
// each encrypted to that machine's key alone (lib/secrets.js). The page that shows this follows each
// request until its machine has stored the value.
import { computed, nextTick, onMounted, ref } from "vue";
import { api } from "../lib/altengine.js";
import { boardSecretValue, boardSecretValueError, sendSecrets } from "../lib/secrets.js";
import SecretField from "./SecretField.vue";

const props = defineProps({
  board: { type: String, required: true },
  secret: { type: Object, required: true }, // { name, as }
  // Each of the person's machines on the board: { m, state, blocker, storing }, as the row works them out.
  machines: { type: Array, required: true },
});
const emit = defineEmits(["requested", "close"]);

const value = ref("");
const sending = ref(false);
const failures = ref([]); // [{ name, message }]: a machine that refused, in the board's words

const fieldId = computed(() => `bsecret-${props.board}-${props.secret.name}`);
/** Why a machine cannot be ticked, or "" when it can. */
function why(r) {
  if (r.storing) return "storing a secret now";
  if (r.blocker) return r.m.online ? "cannot take it yet" : "offline";
  if (r.state === "unseen") return `has not seen ${props.secret.name} yet`;
  if (r.state === "unknown") return "has not reported yet";
  return "";
}
const takers = computed(() => props.machines.filter((r) => !why(r)));
// What the person unticked, not what is ticked: a machine that becomes able while this is open (it has
// just seen the name, or finished storing) is then ticked like every other, unless they said otherwise.
const unticked = ref(new Set());
const targets = computed(() => takers.value.filter((r) => !unticked.value.has(r.m.machine_id)));
const problem = computed(() => boardSecretValueError(props.secret.as, value.value));

function choose(id, on) {
  const next = new Set(unticked.value);
  if (on) next.delete(id);
  else next.add(id);
  unticked.value = next;
}

onMounted(() => nextTick(() => document.getElementById(fieldId.value)?.focus()));

async function send() {
  if (sending.value || problem.value || !targets.value.length) return;
  sending.value = true;
  failures.value = [];
  const values = [{ board: props.board, name: props.secret.name, value: boardSecretValue(props.secret.as, value.value) }];
  const results = await Promise.all(
    targets.value.map(async ({ m }) => {
      try {
        return { m, request: await sendSecrets(api, m, values, "board_secrets") };
      } catch (err) {
        return { m, message: err.message };
      }
    }),
  );
  sending.value = false;
  const sent = results.filter((r) => r.request);
  for (const r of sent) emit("requested", r.m, r.request);
  failures.value = results.filter((r) => !r.request).map((r) => ({ name: r.m.name, message: r.message }));
  // Out of this page's memory once it is on its way to any machine. When every machine refused,
  // nothing left the page and the person may fix what was refused and send it again.
  if (sent.length) {
    value.value = "";
    if (!failures.value.length) emit("close");
  }
}
</script>

<template>
  <form class="bsecretsend stack" autocomplete="off" @submit.prevent="send">
    <SecretField :id="fieldId" v-model="value" :secret="secret" :label="`Value for ${secret.name}`" />
    <fieldset class="bsecretsend__to">
      <legend class="label">Send it to</legend>
      <label v-for="r in machines" :key="r.m.machine_id" class="choice">
        <input
          type="checkbox"
          :checked="!unticked.has(r.m.machine_id) && !why(r)"
          :disabled="!!why(r) || sending"
          @change="choose(r.m.machine_id, $event.target.checked)"
        />
        <span>{{ r.m.name }}<span v-if="why(r)" class="small muted"> — {{ why(r) }}</span></span>
      </label>
    </fieldset>
    <ul v-if="failures.length" class="bsecretsend__failures" role="alert">
      <li v-for="f in failures" :key="f.name" class="notice notice--error small">{{ f.name }}: {{ f.message }}</li>
    </ul>
    <div class="row">
      <button class="primary" type="submit" :disabled="sending || !!problem || !targets.length">
        {{ sending ? "Encrypting…" : targets.length === 1 ? `Send to ${targets[0].m.name}` : `Send to ${targets.length} machines` }}
      </button>
      <button type="button" :disabled="sending" @click="emit('close')">Cancel<span class="sr-only">&nbsp;setting {{ secret.name }}</span></button>
      <span class="small muted">Encrypted in this browser for each machine alone.</span>
    </div>
  </form>
</template>

<style scoped>
.bsecretsend { padding: 0.7rem 0.8rem; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.bsecretsend__to { border: 0; padding: 0; margin: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 13rem), 1fr)); gap: 0.4rem; }
.bsecretsend__to legend { margin-bottom: 0.3rem; }
.bsecretsend__failures { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.3rem; }
.bsecretsend__failures li { margin: 0; overflow-wrap: anywhere; }
</style>
