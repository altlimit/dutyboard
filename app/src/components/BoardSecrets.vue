<script setup>
// Board settings → Secrets: every secret this board names and where each has a value, in one place.
//
// Board secrets are credentials its sessions use for any command, through `dutyboard with-secrets`.
// The owner names them here (`profile.secrets`, one add or remove at a time); everyone on the board
// reads the names and notes, and sets values on machines of their own, sealed in this browser to each
// machine's key.
// The MCP servers' secrets are listed below them with the rows the MCP servers tab uses.
import { computed, ref } from "vue";
import { api } from "../lib/altengine.js";
import {
  MAX_BOARD_SECRETS,
  MAX_SECRET_NOTE,
  addBoardSecret,
  boardSecretKind,
  boardSecretState,
  boardSendBlocker,
  removeBoardSecret,
  secretKind,
  storingRequest,
} from "../lib/secrets.js";
import { changedElsewhere, stampOf } from "../lib/runners.js";
import BoardSecretSend from "./BoardSecretSend.vue";
import SecretMachines from "./SecretMachines.vue";

const props = defineProps({
  board: { type: String, required: true },
  owner: { type: Boolean, default: false },
  secrets: { type: Array, required: true }, // the board's, as saved: [{ name, as, note }]
  mcp: { type: Array, required: true }, // the board's MCP servers, as saved
  machines: { type: Array, required: true }, // the person's own machines that work this board
  sent: { type: Object, default: () => ({}) }, // request_id → a request sent from this page, still followed
  sentMcp: { type: Object, default: () => ({}) }, // machine_id → an `mcp_secrets` one, as SecretMachines takes it
  reportsAtSave: { type: Object, default: () => ({}) }, // machine_id → its reported_at when this page last saved a new name
});
const emit = defineEmits(["saved", "read", "requested", "check", "tab"]);

/** What the page knew of `m`'s reports when it last saved a name, for telling "not seen yet" from "too old". */
const seen = (m) => ({ reportedBefore: props.reportsAtSave[m.machine_id] });
const storing = (m) =>
  Object.values(props.sent).some((r) => r.machine_id === m.machine_id && r.kind === "board_secrets") || !!storingRequest(m, "board_secrets");

/** Each of the person's machines for one secret: where it stands there, and what stops a value going. */
const machineRows = (s) =>
  props.machines.map((m) => ({
    m,
    state: boardSecretState(m, props.board, s.name, seen(m)),
    blocker: boardSendBlocker(m, seen(m)),
    storing: storing(m),
  }));
const rows = computed(() => props.secrets.map((s) => ({ ...s, machines: machineRows(s) })));

function dotLabel(r) {
  if (r.storing) return `${r.m.name}: storing it…`;
  if (r.state === "set") return `${r.m.name}: set`;
  if (r.state === "missing") return `${r.m.name}: missing`;
  if (r.state === "unseen") return `waiting for ${r.m.name} to see it`;
  if (r.state === "old") return `${r.m.name}: update dutyboard`;
  return `${r.m.name} has not reported yet`;
}
/** Replace when every machine that has said anything about it has it; Set while one lacks it. */
const action = (row) => (row.machines.some((r) => r.state === "set") && !row.machines.some((r) => r.state === "missing") ? "Replace" : "Set");

/** One plain line per machine that cannot take a value now, said once rather than on every row. */
const blocked = computed(() => (props.secrets.length ? props.machines.map((m) => ({ m, blocker: boardSendBlocker(m, seen(m)) })).filter((x) => x.blocker) : []));

const open = ref(""); // the secret whose value is being set
const toggle = (name) => (open.value = open.value === name ? "" : name);
function requested(m, request) {
  emit("requested", m, request);
}

// The owner adds and removes names, one at a time, each saved at once. The function replaces the list
// whole, and a machine forgets the value of a name the board stops declaring, so each change is made to
// the list as the board has it at that moment, never to this page's copy, which another tab may have
// overtaken: the add or remove alone is applied, and every name added elsewhere stays.
const draft = ref({ name: "", as: "env", note: "" });
const addError = ref("");
const saving = ref(false);
const saveError = ref("");

const sameSecret = (a, b) => a.as === b.as && (a.note || "") === (b.note || "");
const readBoard = () => api("/board/profile", { project_id: props.board });

/**
 * Apply `change` to the board's secrets as they are now, and save that with the profile's `updated_at`,
 * so the function refuses it if someone else saved in between. `change(list)` answers `{ secrets }`, or
 * `{ error }` when it no longer applies — the page is then shown the board's list. Answers whether it saved.
 */
async function save(change, { added = false, refused = (message) => (saveError.value = message) } = {}) {
  saving.value = true;
  saveError.value = "";
  try {
    const now = await readBoard();
    const secrets = (now.profile && now.profile.secrets) || [];
    const out = change(secrets);
    if (out.error) {
      emit("read", now);
      refused(out.error);
      return false;
    }
    const behind = changedElsewhere(props.secrets, secrets, sameSecret);
    const view = await api("/projects/profile", { project_id: props.board, profile: { secrets: out.secrets }, updated_at: stampOf(now) });
    emit("saved", view, { added, behind });
    return true;
  } catch (err) {
    if (err.status !== 409) {
      saveError.value = err.message;
      return false;
    }
    saveError.value = "Someone else changed this board's secrets at the same moment, so nothing was saved. The list shows what the board has now; make your change again.";
    const now = await readBoard().catch(() => null);
    if (now) emit("read", now);
    return false;
  } finally {
    saving.value = false;
  }
}

async function add() {
  // Checked against the page's list first, to say what the board would refuse without a round trip.
  const out = addBoardSecret(props.secrets, draft.value);
  addError.value = out.error || "";
  if (out.error) return;
  const typed = { ...draft.value };
  if (await save((secrets) => addBoardSecret(secrets, typed), { added: true, refused: (message) => (addError.value = message) })) {
    draft.value = { name: "", as: typed.as, note: "" };
  }
}

async function remove(s) {
  if (!confirm(`Remove ${s.name}? Every machine that works this board forgets its value, and sessions can no longer use it.`)) return;
  if (open.value === s.name) open.value = "";
  await save((secrets) =>
    secrets.some((x) => x.name === s.name) ? { secrets: removeBoardSecret(secrets, s.name) } : { error: `${s.name} had already been removed elsewhere. The list shows what the board has now.` },
  );
}

// The MCP servers' secrets, as saved: a machine knows only those.
const mcpGroups = computed(() => props.mcp.filter((s) => (s.secrets || []).length));
const example = computed(() => (props.secrets[0] ? props.secrets[0].name : "NPM_TOKEN"));
</script>

<template>
  <div class="stack">
    <section class="panel stack" aria-labelledby="bsec-h">
      <h2 id="bsec-h" style="margin: 0">Board secrets</h2>
      <p class="muted small" style="margin: 0">
        Credentials this board's sessions use for any command — an npm token, a deploy key. The board keeps only their
        names; each machine that works it keeps the values, sent there encrypted for that machine alone.
        <template v-if="!owner">Only the owner names them; you set their values on machines of your own.</template>
      </p>

      <p v-if="saveError" class="notice notice--error small" role="alert" style="margin: 0">{{ saveError }}</p>

      <template v-if="secrets.length">
        <p v-if="!machines.length" class="small muted" style="margin: 0">
          None of your machines works this board, so there is nowhere here to set a value. Link one under Machines, or set
          them on a machine that works it with <code class="mono">dutyboard --secrets</code>.
        </p>
        <ul v-else-if="blocked.length" class="bsecrets__blocked">
          <li v-for="x in blocked" :key="x.m.machine_id" class="small muted">
            {{ x.blocker.reason }} <code v-if="x.blocker.fix" class="mono">{{ x.blocker.fix }}</code><template v-if="x.blocker.fix"> there.</template>
          </li>
        </ul>
      </template>

      <ul v-if="rows.length" class="bsecrets">
        <li v-for="s in rows" :key="s.name" class="bsecret">
          <div class="bsecret__line">
            <span class="bsecret__what">
              <strong class="mono">{{ s.name }}</strong>
              <span class="small muted">{{ boardSecretKind(s.as) }}</span>
            </span>
            <span class="bsecret__acts">
              <button v-if="machines.length" type="button" :aria-expanded="open === s.name" @click="toggle(s.name)">
                {{ open === s.name ? "Cancel" : action(s) }}<span class="sr-only">&nbsp;{{ s.name }}</span>
              </button>
              <button v-if="owner" type="button" class="link small" :disabled="saving" @click="remove(s)">Remove<span class="sr-only">&nbsp;{{ s.name }}</span></button>
            </span>
          </div>
          <p v-if="s.note" class="hint" style="margin: 0">{{ s.note }}</p>
          <ul v-if="machines.length" class="bsecret__dots">
            <li v-for="r in s.machines" :key="r.m.machine_id">
              <span class="secretdot" :class="{ 'secretdot--set': r.state === 'set' && !r.storing, 'secretdot--missing': r.state === 'missing' && !r.storing }">{{ dotLabel(r) }}</span>
              <button v-if="r.state === 'unseen' && r.m.online && !r.storing" type="button" class="link small" @click="emit('check', r.m)">
                Ask it to look now<span class="sr-only"> ({{ r.m.name }})</span>
              </button>
            </li>
          </ul>
          <BoardSecretSend v-if="open === s.name" :board="board" :secret="s" :machines="s.machines" @requested="requested" @close="open = ''" />
        </li>
      </ul>
      <p v-else class="small muted" style="margin: 0">This board names no secrets yet.</p>

      <form v-if="owner" class="bsecrets__add stack" autocomplete="off" @submit.prevent="add">
        <h3 class="label" style="margin: 0">Add a board secret</h3>
        <div class="bsecrets__addrow">
          <div class="field">
            <label for="bsec-name">Name</label>
            <input
              id="bsec-name"
              v-model="draft.name"
              class="mono"
              maxlength="64"
              spellcheck="false"
              placeholder="NPM_TOKEN"
              :aria-invalid="addError ? 'true' : undefined"
              :aria-describedby="addError ? 'bsec-add-err' : 'bsec-name-hint'"
            />
            <p id="bsec-name-hint" class="hint">Capital letters, digits and _. Sessions see it under this name.</p>
          </div>
          <div class="field">
            <label for="bsec-as">Given to a command as</label>
            <select id="bsec-as" v-model="draft.as">
              <option value="env">An environment variable</option>
              <option value="file">A file (its path in the variable)</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="bsec-note">What it is for <span class="muted">(optional)</span></label>
          <input id="bsec-note" v-model="draft.note" :maxlength="MAX_SECRET_NOTE" placeholder="Publishing the package to npm, on release duties only" />
          <p class="hint">Agents read this to know when to use it. Everyone on the board can read it: never the value itself.</p>
        </div>
        <p v-if="addError" id="bsec-add-err" class="small bsecrets__error" role="alert">{{ addError }}</p>
        <div class="row">
          <button class="primary" type="submit" :disabled="saving || !draft.name.trim() || secrets.length >= MAX_BOARD_SECRETS">
            {{ saving ? "Saving…" : "Add" }}
          </button>
          <span class="small muted">{{ secrets.length }} of {{ MAX_BOARD_SECRETS }}</span>
        </div>
      </form>
    </section>

    <section class="panel stack" aria-labelledby="bsec-mcp-h">
      <h2 id="bsec-mcp-h" style="margin: 0">MCP server secrets</h2>
      <p class="muted small" style="margin: 0">
        What this board's MCP servers are given. Their names are added and removed on the
        <button type="button" class="link" @click="emit('tab', 'mcp')">MCP servers</button> tab.
      </p>
      <p v-if="mcpGroups.length && !machines.length" class="small muted" style="margin: 0">
        None of your machines works this board, so there is nowhere here to set their values.
      </p>
      <section v-for="g in mcpGroups" :key="g.name" class="bsecrets__mcp" :aria-labelledby="`bsec-mcp-${g.name}`">
        <h3 :id="`bsec-mcp-${g.name}`" class="bsecrets__mcphead">MCP server <span class="mono">{{ g.name }}</span></h3>
        <ul class="bsecrets">
          <li v-for="n in g.secrets" :key="n" class="bsecret">
            <span class="bsecret__what">
              <strong class="mono">{{ n }}</strong>
              <span class="small muted">{{ secretKind({ name: n, header: !!g.url }) }}</span>
            </span>
            <SecretMachines
              v-if="machines.length"
              :board="board"
              :server="g.name"
              :name="n"
              :header="!!g.url"
              :machines="machines"
              :sent="sentMcp"
              @requested="requested"
              @check="emit('check', $event)"
            />
          </li>
        </ul>
      </section>
      <p v-if="!mcpGroups.length" class="small muted" style="margin: 0">No MCP server on this board names a secret.</p>
    </section>

    <section class="panel stack" aria-labelledby="bsec-safe-h">
      <h2 id="bsec-safe-h" style="margin: 0">What is protected, and what is not</h2>
      <p class="small" style="margin: 0">A session uses a board secret only through one command, which puts it in that command's environment alone:</p>
      <pre class="token bsecrets__cmd">dutyboard with-secrets {{ example }} -- npm publish</pre>
      <ul class="small bsecrets__safe">
        <li>Values are encrypted in this browser for each machine; DutyBoard carries them and cannot read them. Members see names and notes, never values.</li>
        <li>What the command prints passes through <code class="mono">with-secrets</code>, which masks every value of this board's secrets before the agent reads it.</li>
        <li><strong>Masking is for accidents.</strong> A session that sets out to leak a secret can: anything it may use, it can misuse. Give each board narrow tokens you can revoke.</li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.bsecrets { list-style: none; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: 8px; }
.bsecret { display: grid; gap: 0.35rem; padding: 0.6rem 0.75rem; min-width: 0; }
.bsecret + .bsecret { border-top: 1px solid var(--border); }
.bsecret__line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.3rem 0.7rem; }
.bsecret__what { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 0.5rem; min-width: 0; overflow-wrap: anywhere; }
.bsecret__acts { display: flex; align-items: center; gap: 0.7rem; }
.bsecret__dots { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 0.2rem 1rem; }
.bsecret__dots li { display: flex; flex-wrap: wrap; align-items: center; gap: 0.2rem 0.6rem; overflow-wrap: anywhere; }
.bsecrets__blocked { margin: 0; padding-left: 1.1rem; display: grid; gap: 0.2rem; }
.bsecrets__blocked code, .bsecrets__cmd { overflow-wrap: anywhere; }
.bsecrets__add { border-top: 1px solid var(--border); padding-top: 0.8rem; }
.bsecrets__addrow { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: 0.75rem; }
.bsecrets__addrow .field + .field { margin-top: 0; }
.bsecrets__error { color: var(--danger); margin: 0; }
.bsecrets__mcphead { margin: 0 0 0.4rem; font-size: 0.95rem; font-weight: 600; overflow-wrap: anywhere; }
.bsecrets__cmd { margin: 0; white-space: pre-wrap; }
.bsecrets__safe { margin: 0; padding-left: 1.1rem; display: grid; gap: 0.3rem; }
</style>
