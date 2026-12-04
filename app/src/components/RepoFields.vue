<script setup>
import { computed, nextTick, ref } from "vue";
import { DEPLOY_METHODS } from "../lib/runners.js";

const props = defineProps({
  repo: { type: Object, required: true },
  idPrefix: { type: String, required: true },
  main: { type: Boolean, default: false },
  saved: { type: Boolean, default: false },
  creating: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  readOnly: { type: Boolean, default: false },
  errors: { type: Object, default: () => ({}) },
});
const emit = defineEmits(["repo-url", "remove"]);

const editing = ref(false);
const urlInput = ref(null);
const nameInput = ref(null);
const editButton = ref(null);
const expanded = computed(() => !props.saved || editing.value);
const urlId = computed(() => `${props.idPrefix}-${props.main ? "repo" : "url"}`);
const title = computed(() => props.main ? "Main repository" : props.repo.name || "New repository");
const methods = computed(() => props.main ? DEPLOY_METHODS : DEPLOY_METHODS.filter((method) => method.key !== "altengine"));
const usesWorkflows = computed(() => ["ci", "ci-dispatch"].includes(props.repo.deploy_method));
const ships = computed(() => {
  const label = methods.value.find((method) => method.key === props.repo.deploy_method)?.label;
  const detail = usesWorkflows.value ? props.repo.deploy_workflows : props.repo.deploy_method === "command" ? props.repo.deploy_command : "";
  return detail.trim() ? `${label} · ${detail}` : label;
});

async function toggle() {
  editing.value = !editing.value;
  await nextTick();
  if (!editing.value) editButton.value?.focus();
  else if (!props.readOnly) urlInput.value?.focus();
}

async function focusField(field = "url") {
  if (props.saved) editing.value = true;
  await nextTick();
  (field === "name" ? nameInput.value : urlInput.value)?.focus();
}

defineExpose({ focusField });
</script>

<template>
  <div class="panel repo-fields" role="group" :aria-labelledby="`${idPrefix}-repo-title`">
    <div class="row row--between">
      <div class="repo-summary">
        <strong :id="`${idPrefix}-repo-title`">{{ title }}</strong>
        <span v-if="saved && !expanded" class="small muted"> · <span class="mono">{{ repo.repo_url }}</span> · {{ ships }}</span>
        <span v-if="!main && !saved" class="small muted"> · Not saved yet</span>
      </div>
      <div v-if="saved || !main" class="row">
        <button
          v-if="saved"
          ref="editButton"
          type="button"
          class="link small"
          :disabled="disabled"
          :aria-expanded="expanded"
          @click="toggle"
        >{{ expanded ? "Close" : readOnly ? "View" : "Edit" }}<span class="sr-only">&nbsp;{{ title }}</span></button>
        <button v-if="!main && !readOnly" type="button" class="link small" :disabled="disabled" @click="emit('remove')">
          Remove<span class="sr-only">&nbsp;{{ title }}</span>
        </button>
      </div>
    </div>

    <fieldset v-if="expanded" class="stack repo-editor" :disabled="disabled || readOnly">
      <slot v-if="creating" name="new-repo" />
      <div v-else class="field">
        <label :for="urlId">Repository URL</label>
        <input
          :id="urlId"
          ref="urlInput"
          :value="repo.repo_url"
          aria-required="true"
          :aria-invalid="errors.url ? 'true' : undefined"
          :aria-describedby="errors.url ? `${urlId}-error` : undefined"
          class="mono"
          placeholder="git@github.com:you/project.git"
          @input="emit('repo-url', $event.target.value)"
        />
        <p v-if="errors.url" :id="`${urlId}-error`" class="hint" role="alert">{{ errors.url }}</p>
        <p v-else-if="main" class="hint">
          Each machine keeps its own clone. If you change the URL, machines clone the new repository and active duties
          finish where they started.
        </p>
      </div>

      <div v-if="!main" class="field">
        <label :for="`${idPrefix}-name`">Folder name</label>
        <input
          :id="`${idPrefix}-name`"
          ref="nameInput"
          v-model="repo.name"
          :readonly="saved"
          :aria-invalid="errors.name ? 'true' : undefined"
          :aria-describedby="`${idPrefix}-name-hint`"
          class="mono"
          @input="repo.nameEdited = true"
        />
        <p :id="`${idPrefix}-name-hint`" class="hint" :role="errors.name ? 'alert' : undefined">
          {{ errors.name || (saved ? "To rename, remove it and add it again; what setup recorded for it is not kept." : "Filled in from the repository URL. You can change it before saving.") }}
        </p>
      </div>

      <component :is="!main && !saved ? 'details' : 'div'" class="stack">
        <summary v-if="!main && !saved">Branch, tests and how it ships — setup fills in what it finds</summary>
        <div v-if="!creating" class="field">
          <label :for="`${idPrefix}-branch`">Main branch <span class="muted">(optional)</span></label>
          <input :id="`${idPrefix}-branch`" v-model="repo.default_branch" maxlength="100" placeholder="the repository's default" />
        </div>
        <div v-if="main" class="field">
          <label :for="`${idPrefix}-stack`">Stack <span class="muted">(optional, comma-separated)</span></label>
          <input :id="`${idPrefix}-stack`" v-model="repo.stack" placeholder="Godot 4, GDScript, Playwright" />
          <p v-if="creating" class="hint">The new project is built on this. Left empty, its first duty chooses.</p>
        </div>
        <div class="field">
          <label :for="`${idPrefix}-test`">Test command <span class="muted">(optional)</span></label>
          <input :id="`${idPrefix}-test`" v-model="repo.test_command" maxlength="500" class="mono" placeholder="npm test" />
          <p class="hint">Run from this repository before work lands. Setup fills this in when it finds one.</p>
        </div>
        <div class="field">
          <label :for="`${idPrefix}-deploy`">Ships by</label>
          <select :id="`${idPrefix}-deploy`" v-model="repo.deploy_method">
            <option v-for="method in methods" :key="method.key" :value="method.key">{{ method.label }}</option>
          </select>
        </div>
        <div v-if="usesWorkflows" class="field">
          <label :for="`${idPrefix}-wf`">Workflow files <span class="muted">(comma-separated)</span></label>
          <input :id="`${idPrefix}-wf`" v-model="repo.deploy_workflows" :aria-describedby="`${idPrefix}-wf-hint`" class="mono" placeholder="deploy.yml, release.yml" />
          <p :id="`${idPrefix}-wf-hint`" class="hint">
            Each is followed after a duty lands. One that does not start for a commit is left out.
            {{ main ? "A machine on an older dutyboard follows only the first." : "Machines need an updated dutyboard to follow this repository." }}
            Use <code>\,</code> for a comma in a filename and <code>\\</code> for a backslash.
          </p>
        </div>
        <div v-if="repo.deploy_method === 'command'" class="field">
          <label :for="`${idPrefix}-cmd`">Deploy command</label>
          <input :id="`${idPrefix}-cmd`" v-model="repo.deploy_command" class="mono" placeholder="npm run deploy" />
        </div>
        <slot v-if="main && repo.deploy_method === 'command'" name="deploy-secrets" />
        <slot v-if="main && repo.deploy_method === 'altengine'" name="deploy-targets" />
      </component>
    </fieldset>
  </div>
</template>

<style scoped>
.repo-fields { padding: 0.65rem 0.8rem; min-width: 0; }
.repo-summary { min-width: 0; overflow-wrap: anywhere; }
.repo-editor { margin-top: 0.75rem; }
</style>
