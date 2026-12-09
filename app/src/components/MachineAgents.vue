<script setup>
import { computed, ref, watch } from "vue";
import { AGENTS, optionKey, optionLabel } from "../lib/runners.js";
import { LEVELS, levelLabel } from "../lib/team.js";
const props = defineProps({ machine: { type: Object, required: true }, disabled: Boolean });
const emit = defineEmits(["save", "refresh"]);
const options = ref([]);
const dirty = ref(false);
const editing = ref(-1);
const agent = ref("codex");
const model = ref("");
const effort = ref("");
watch(() => JSON.stringify(props.machine.agent_options), () => {
  if (dirty.value) return;
  options.value = (props.machine.agent_options || []).map((o) => ({ ...o }));
  editing.value = -1;
}, { immediate: true });
const items = computed(() => props.machine.readiness?.items || []);
const item = computed(() => items.value.find((it) => it.key === agent.value));
const models = computed(() => item.value?.models || []);
const efforts = computed(() => models.value.find((m) => m.id === model.value)?.efforts || []);
watch(agent, () => { model.value = ""; effort.value = ""; });
watch(model, () => { effort.value = ""; });
const choice = computed(() => ({ agent: agent.value, model: model.value, effort: effort.value }));
const canAdd = computed(() => item.value && item.value.state !== "todo" && options.value.length < 30 && !options.value.some((o) => optionKey(o) === optionKey(choice.value)));
function add() { options.value.push({ ...choice.value }); dirty.value = true; }
function move(i, delta) {
  if (editing.value === i) editing.value = i + delta;
  else if (editing.value === i + delta) editing.value = i;
  const next = [...options.value];
  [next[i], next[i + delta]] = [next[i + delta], next[i]];
  options.value = next;
  dirty.value = true;
}
function toggle(i) {
  if (options.value[i].disabled) delete options.value[i].disabled;
  else options.value[i].disabled = true;
  dirty.value = true;
}
function remove(i) {
  if (editing.value === i) editing.value = -1;
  else if (editing.value > i) editing.value -= 1;
  options.value.splice(i, 1);
  dirty.value = true;
}
/**
 * Editing a line in place: its agent, model and effort change while its level, disabled state and
 * position stay. The model list is the CLI's report, plus the line's own model if the report no
 * longer has it, so opening the editor never silently drops what is saved.
 */
const edit = ref({ agent: "", model: "", effort: "" });
const editItem = computed(() => items.value.find((it) => it.key === edit.value.agent));
const editModels = computed(() => {
  const list = editItem.value?.models || [];
  const m = edit.value.model;
  return m && !list.some((x) => x.id === m) ? [...list, { id: m }] : list;
});
const editEfforts = computed(() => {
  const list = editModels.value.find((m) => m.id === edit.value.model)?.efforts || [];
  const e = edit.value.effort;
  return e && !list.includes(e) ? [...list, e] : list;
});
const editClash = computed(() => editing.value >= 0 && options.value.some((o, j) => j !== editing.value && optionKey(o) === optionKey(edit.value)));
function startEdit(i) {
  const o = options.value[i];
  edit.value = { agent: o.agent, model: o.model || "", effort: o.effort || "" };
  editing.value = i;
}
function editAgent(value) { edit.value = { agent: value, model: "", effort: "" }; }
function editModel(value) { edit.value = { ...edit.value, model: value, effort: "" }; }
function applyEdit() {
  if (editing.value < 0 || editClash.value) return;
  const o = options.value[editing.value];
  o.agent = edit.value.agent;
  if (edit.value.model) o.model = edit.value.model; else delete o.model;
  if (edit.value.effort) o.effort = edit.value.effort; else delete o.effort;
  editing.value = -1;
  dirty.value = true;
}
/**
 * The level a combination works at, for boards with a team: the owner's choice, or — left on
 * automatic — what the board reads from its model and effort. A combination added here and not yet
 * saved has no reading to show until it is.
 */
const autoLevel = (o) => {
  const at = (props.machine.agent_options || []).findIndex((saved) => optionKey(saved) === optionKey(o));
  return at >= 0 ? (props.machine.auto_levels || [])[at] || "" : "";
};
function setLevel(i, level) {
  if (level) options.value[i].level = level;
  else delete options.value[i].level;
  dirty.value = true;
}
function save() { emit("save", options.value.map((o) => ({ ...o }))); }
// Only acknowledge a successful save; failed requests leave the draft intact.
watch(() => JSON.stringify(props.machine.agent_options), (value) => {
  if (value === JSON.stringify(options.value)) dirty.value = false;
});
</script>

<template>
  <section class="stack" :aria-labelledby="`options-${machine.machine_id}`">
    <div class="row row--between">
      <h3 :id="`options-${machine.machine_id}`" style="margin: 0">Available agents and models</h3>
      <button type="button" class="link small" :disabled="disabled || !machine.online" @click="emit('refresh')">Refresh models</button>
    </div>
    <p class="hint">Enable combinations and order them by preference. Boards use enabled combinations in this order by default; boards and duties can override the order. Disable a combination to keep it saved without using it.</p>
    <p class="hint">
      On a board with a team, each role asks for a level rather than a model — light for routing, standard for most building, senior for
      risky work and reviewing, principal for design — and this machine works it with its combinations at that level, in this order.
      With none at a level it uses the nearest one above, then below, so a duty is never left waiting for a model this machine does not have.
    </p>
    <p v-if="machine.agent_options == null" class="notice small">Existing boards still use their previous agent settings. Saving here makes this list the machine's allowed combinations.</p>
    <ol v-if="options.length" class="stack" style="padding-left: 1.25rem">
      <li v-for="(o, i) in options" :key="optionKey(o)">
        <form v-if="editing === i" class="row" :aria-label="`Edit ${optionLabel(o)}`" @submit.prevent="applyEdit">
          <label class="sr-only" :for="`edit-agent-${machine.machine_id}`">Agent</label>
          <select :id="`edit-agent-${machine.machine_id}`" :value="edit.agent" :disabled="disabled" style="width: auto" @change="editAgent($event.target.value)">
            <option v-for="a in AGENTS" :key="a.key" :value="a.key">{{ a.label }}</option>
          </select>
          <label class="sr-only" :for="`edit-model-${machine.machine_id}`">Model</label>
          <select :id="`edit-model-${machine.machine_id}`" :value="edit.model" :disabled="disabled" style="width: auto" @change="editModel($event.target.value)">
            <option value="">CLI default</option>
            <option v-for="m in editModels" :key="m.id" :value="m.id">{{ m.label || m.id }}</option>
          </select>
          <label class="sr-only" :for="`edit-effort-${machine.machine_id}`">Effort</label>
          <select :id="`edit-effort-${machine.machine_id}`" v-model="edit.effort" :disabled="disabled" style="width: auto">
            <option value="">default effort</option>
            <option v-for="e in editEfforts" :key="e" :value="e">{{ e }}</option>
          </select>
          <button type="submit" :disabled="disabled || editClash">Apply</button>
          <button type="button" class="link small" @click="editing = -1">Cancel</button>
          <span v-if="editClash" class="notice small">That combination is already in the list.</span>
        </form>
        <div v-else class="row row--between">
          <span style="overflow-wrap: anywhere; min-width: 0">{{ optionLabel(o) }} <span v-if="o.disabled" class="badge">Disabled</span></span>
          <div class="row">
            <label class="sr-only" :for="`level-${machine.machine_id}-${i}`">Level of {{ optionLabel(o) }}</label>
            <select :id="`level-${machine.machine_id}-${i}`" :value="o.level || ''" :disabled="disabled" style="width: auto" @change="setLevel(i, $event.target.value)">
              <option value="">Level: automatic{{ autoLevel(o) ? ` (${levelLabel(autoLevel(o)).toLowerCase()})` : "" }}</option>
              <option v-for="l in LEVELS" :key="l.key" :value="l.key">{{ l.label }}</option>
            </select>
            <button type="button" :disabled="disabled" :aria-label="`Edit ${optionLabel(o)}`" @click="startEdit(i)">Edit</button>
            <button type="button" :disabled="disabled" :aria-pressed="!o.disabled" :aria-label="`${o.disabled ? 'Enable' : 'Disable'} ${optionLabel(o)}`" @click="toggle(i)">{{ o.disabled ? "Enable" : "Disable" }}</button>
            <button type="button" :disabled="disabled || i === 0" :aria-label="`Move ${optionLabel(o)} up`" @click="move(i, -1)">Move up</button>
            <button type="button" :disabled="disabled || i === options.length - 1" :aria-label="`Move ${optionLabel(o)} down`" @click="move(i, 1)">Move down</button>
            <button type="button" class="link small" :disabled="disabled" :aria-label="`Remove ${optionLabel(o)}`" @click="remove(i)">Remove</button>
          </div>
        </div>
      </li>
    </ol>
    <p v-else class="muted small">No combinations enabled. Saving an empty list stops this machine from starting new agent sessions.</p>
    <p v-if="options.length && options.every((o) => o.disabled)" class="notice small">All combinations are disabled. This machine will not start new agent sessions after saving.</p>
    <fieldset class="stack" :disabled="disabled">
      <legend class="sr-only">Add an available combination</legend>
      <div class="field">
        <label :for="`agent-${machine.machine_id}`">Agent</label>
        <select :id="`agent-${machine.machine_id}`" v-model="agent">
          <option v-for="a in AGENTS" :key="a.key" :value="a.key">{{ a.label }}</option>
        </select>
      </div>
      <p v-if="!item || item.state === 'todo'" class="hint">Install and sign in to this agent using the checklist above, then refresh models.</p>
      <p v-if="item?.models_error" class="notice notice--warn small">{{ item.models_error }} Saved choices are kept.</p>
      <div class="field">
        <label :for="`model-${machine.machine_id}`">Model from this CLI</label>
        <select :id="`model-${machine.machine_id}`" v-model="model">
          <option value="">CLI default</option>
          <option v-for="m in models" :key="m.id" :value="m.id">{{ m.label || m.id }} ({{ m.id }})</option>
        </select>
      </div>
      <div class="field">
        <label :for="`effort-${machine.machine_id}`">Effort</label>
        <select :id="`effort-${machine.machine_id}`" v-model="effort">
          <option value="">CLI default</option>
          <option v-for="e in efforts" :key="e" :value="e">{{ e }}</option>
        </select>
        <p class="hint">Only effort levels reported by this CLI are offered.</p>
      </div>
      <div class="row">
        <button type="button" :disabled="!canAdd" @click="add">Add combination</button>
        <button type="button" class="btn--primary" :disabled="disabled || editing >= 0 || (!dirty && machine.agent_options != null)" @click="save">Save availability</button>
      </div>
    </fieldset>
  </section>
</template>
