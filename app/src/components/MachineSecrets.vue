<script setup>
// Every secret one machine's boards name — their own, and their MCP servers' — and whether the machine
// has its value, set from here.
//
// A value typed here is encrypted in the browser to a key only that machine holds, and only the
// ciphertext is sent: the board that carries it to the machine cannot read it, and neither can anyone
// else on a board. That is what makes it safe to type an API token into a web page at all. The same
// secrets can still be set on the machine itself, with `dutyboard --mcp-secrets` and `dutyboard --secrets`.
import { computed, nextTick, ref } from "vue";
import { api } from "../lib/altengine.js";
import {
  boardSecretKind,
  boardSecretValue,
  boardSecretValueError,
  boardSendBlocker,
  secretKey,
  secretKind,
  secretValue,
  sendBlocker,
  sendSecrets,
  DEFAULT_SCHEME,
} from "../lib/secrets.js";
import SecretField from "./SecretField.vue";

const props = defineProps({
  machine: { type: Object, required: true },
  secrets: { type: Array, required: true }, // the missing MCP ones: [{ board, server, name, header, note }]
  stored: { type: Array, default: () => [] }, // the MCP ones it already has, the same shape, to replace
  boardSecrets: { type: Array, default: () => [] }, // its boards' own: [{ board, name, as, set }]
  storing: { type: Boolean, default: false }, // an `mcp_secrets` request is already carrying values there
  storingBoard: { type: Boolean, default: false }, // a `board_secrets` one is
  disabled: { type: Boolean, default: false },
});
const emit = defineEmits(["requested"]);

const open = ref({}); // key → the row's field is showing
const values = ref({}); // key → what is typed
const schemes = ref({}); // key → an Authorization header's scheme
const sending = ref(false);
const error = ref("");

// A board secret has no server; its key cannot be mistaken for an MCP secret's, which has three parts.
const keyOf = (s) => (s.as ? `${s.board}/${s.name}` : secretKey(s));
const fieldId = (s) => `secret-${props.machine.machine_id}-${keyOf(s)}`;
const mcpSecrets = computed(() => [...props.secrets.map((s) => ({ ...s, set: false })), ...props.stored.map((s) => ({ ...s, set: true }))]);
const all = computed(() => [...props.boardSecrets, ...mcpSecrets.value]);
const groups = computed(() => {
  const out = [];
  for (const s of all.value) {
    const server = s.as ? "" : s.server;
    let group = out.find((g) => g.board === s.board && g.server === server);
    if (!group) out.push((group = { board: s.board, server, note: s.note, secrets: [] }));
    group.secrets.push(s);
  }
  return out;
});
const valueOf = (s) => values.value[keyOf(s)] || "";
const filled = computed(() => all.value.filter((s) => open.value[keyOf(s)] && valueOf(s).trim()));
const anyOpen = computed(() => Object.values(open.value).some(Boolean));
/** A board secret's value the machine would refuse holds back the whole send, so nothing goes half-sent. */
const refused = computed(() => filled.value.some((s) => s.as && boardSecretValueError(s.as, valueOf(s))));

const blocker = computed(() => (mcpSecrets.value.length ? sendBlocker(props.machine) : null));
const boardBlocker = computed(() => (props.boardSecrets.length ? boardSendBlocker(props.machine) : null));
/** Whether a row cannot be set now: its kind is being stored, or cannot be sent to this machine. */
const lockedRow = (s) => props.disabled || sending.value || (s.as ? props.storingBoard || !!boardBlocker.value : props.storing || !!blocker.value);
const setCount = computed(() => all.value.filter((s) => s.set).length);
/** What stops each kind, said once when both are stopped for the same reason (offline). */
const blockers = computed(() => [boardBlocker.value, blocker.value].filter((b, i, list) => b && list.findIndex((x) => x && x.reason === b.reason) === i));

function toggle(s) {
  const key = keyOf(s);
  // An alert from the last Send is about rows as they were then.
  error.value = "";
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
  error.value = "";
  open.value = {};
  values.value = {};
  schemes.value = {};
}
function closeRows(rows) {
  const keys = new Set(rows.map(keyOf));
  const keep = (map) => Object.fromEntries(Object.entries(map).filter(([key]) => !keys.has(key)));
  open.value = keep(open.value);
  values.value = keep(values.value);
  schemes.value = keep(schemes.value);
}

// MCP secrets and board secrets are stored by requests of their own kinds, so one Send makes up to two.
async function send() {
  const ready = filled.value.filter((s) => !lockedRow(s));
  if (!ready.length || refused.value) return;
  sending.value = true;
  error.value = "";
  const mcp = ready.filter((s) => !s.as);
  const board = ready.filter((s) => s.as);
  let mcpSent = false;
  try {
    // Each set of rows leaves this page's memory as soon as it is on its way, even if the other is refused.
    if (mcp.length) {
      const payload = mcp.map((s) => ({ board: s.board, server: s.server, name: s.name, value: secretValue(s, valueOf(s), schemes.value[keyOf(s)] ?? DEFAULT_SCHEME) }));
      emit("requested", await sendSecrets(api, props.machine, payload));
      closeRows(mcp);
      mcpSent = true;
    }
    if (board.length) {
      const payload = board.map((s) => ({ board: s.board, name: s.name, value: boardSecretValue(s.as, valueOf(s)) }));
      emit("requested", await sendSecrets(api, props.machine, payload, "board_secrets"));
      closeRows(board);
    }
  } catch (err) {
    // Half of a Send can go: say which, beside the rows still open to send again.
    error.value = mcpSent && board.length
      ? `The MCP server secrets are on their way to ${props.machine.name}; the board secrets were not sent: ${err.message}`
      : err.message;
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <form class="stack" autocomplete="off" @submit.prevent="send">
    <p class="small" style="margin: 0">
      <strong>{{ setCount }} of {{ all.length }} set</strong> on {{ machine.name }}.
      Each value is encrypted in this browser for {{ machine.name }} alone before it is sent; DutyBoard carries it there and cannot read it.
    </p>
    <p v-for="b in blockers" :key="b.reason" class="small muted" style="margin: 0">
      {{ b.reason }} <code v-if="b.fix" class="mono">{{ b.fix }}</code><template v-if="b.fix"> there.</template>
    </p>
    <p v-if="!blockers.length && machine.remote_setup === 'ask'" class="small muted" style="margin: 0">
      Someone at {{ machine.name }} accepts what is sent by running <code class="mono">dutyboard</code> there.
    </p>
    <p v-if="storing || storingBoard" class="small" role="status" style="margin: 0">Storing them on {{ machine.name }}…</p>
    <section v-for="g in groups" :key="`${g.board}/${g.server}`" class="secretgroup" :aria-labelledby="`sg-${machine.machine_id}-${g.board}-${g.server}`">
      <h3 :id="`sg-${machine.machine_id}-${g.board}-${g.server}`" class="secretgroup__head">
        <template v-if="g.server">{{ g.board }} — MCP server <span class="mono">{{ g.server }}</span></template>
        <template v-else>{{ g.board }} — board secrets</template>
      </h3>
      <p v-if="g.note" class="hint" style="margin: 0 0 0.3rem">{{ g.note }}</p>
      <ul class="secretrows">
        <li v-for="s in g.secrets" :key="keyOf(s)" class="secretrow">
          <div class="secretrow__line">
            <span class="secretdot" :class="s.set ? 'secretdot--set' : 'secretdot--missing'">{{ s.set ? "set" : "missing" }}</span>
            <span class="secretrow__what">
              <span class="mono">{{ s.name }}</span>
              <span class="small muted">{{ s.as ? boardSecretKind(s.as) : secretKind(s) }}</span>
            </span>
            <button type="button" class="secretrow__act" :disabled="lockedRow(s)" :aria-expanded="!!open[keyOf(s)]" @click="toggle(s)">
              {{ open[keyOf(s)] ? "Cancel" : s.set ? "Replace" : "Set" }}<span class="sr-only">&nbsp;{{ s.name }}</span>
            </button>
          </div>
          <SecretField
            v-if="open[keyOf(s)]"
            :id="fieldId(s)"
            v-model="values[keyOf(s)]"
            v-model:scheme="schemes[keyOf(s)]"
            :secret="s"
            :label="`${s.set ? 'New value' : 'Value'} for ${s.name}, ${g.board}${g.server ? ' ' + g.server : ''}`"
          />
        </li>
      </ul>
    </section>

    <p v-if="error" class="notice notice--error small" role="alert" style="margin: 0">{{ error }}</p>
    <div v-if="anyOpen" class="row">
      <button class="primary" type="submit" :disabled="sending || refused || !filled.some((s) => !lockedRow(s))">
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
