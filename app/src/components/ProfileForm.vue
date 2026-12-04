<script setup>
import { computed, nextTick, ref } from "vue";
import AgentPriority from "./AgentPriority.vue";
import McpServers from "./McpServers.vue";
import RepoFields from "./RepoFields.vue";
import { expiryChoices } from "../lib/duties.js";
import { UPDATE_COMMAND } from "../lib/secrets.js";
import {
  GIT_MODES,
  MAX_DEPLOY_SECRETS,
  PROJECT_TYPES,
  noRepo,
  availableOptions,
  permissionEffects,
  permissionModes,
  repoDraft,
  repoNameFromUrl,
  withoutDeployChecks,
} from "../lib/runners.js";

// The questions a board is created with, and edited with later: what the project is, how its work
// lands, and how agents run on it. The model is a draft from lib/runners.js `profileDraft`; the
// parent sends `profilePayload(draft)` to the function.
//
// `idPrefix` keeps label/input ids unique when the form could appear twice on one page.

const draft = defineModel({ type: Object, required: true });
// `offerNewRepo`, on a board being made: its repository can be a new one, made on GitHub by one of your
// machines, instead of a URL. The parent fills the `new-repo` slot with what to make and binds `creating`.
const creating = defineModel("creating", { type: Boolean, default: false });
const props = defineProps({
  machines: { type: Array, default: () => [] },
  idPrefix: { type: String, default: "pf" },
  disabled: { type: Boolean, default: false },
  readOnly: { type: Boolean, default: false },
  mainSaved: { type: Boolean, default: false },
  offerNewRepo: { type: Boolean, default: false },
  mcp: { type: Boolean, default: true },
  // The board's declared secrets, for picking the ones its deploy command needs. Null on a board being
  // made, which has none to pick yet.
  secrets: { type: Array, default: null },
  // Your machines working the board, with their readiness reports: those too old to check deploys are named.
  reportingMachines: { type: Array, default: () => [] },
});
const emit = defineEmits(["secrets-tab"]);
const disabled = computed(() => props.disabled || props.readOnly);
const notChecking = computed(() => (draft.value.deploy_check_after ? withoutDeployChecks(props.reportingMachines) : []));
const secretsFull = computed(() => draft.value.deploy_secrets.length >= MAX_DEPLOY_SECRETS);

// The agents that may work the board — the machines' defaults, or its own priority list — each take
// the one permission choice in their own terms, so what it means for each is said where it is chosen.
const agentChoices = computed(() => (draft.value.use_machine_defaults ? availableOptions(props.machines) : (draft.value.options ?? [{ agent: draft.value.agent }])));
const modes = computed(() => permissionModes(agentChoices.value));
const effects = computed(() => permissionEffects(agentChoices.value, draft.value.permission_mode));
// `files`: no repository — one-off tasks, or an account run through its MCP servers (`service`).
const files = computed(() => noRepo(draft.value.workspace));
const service = computed(() => draft.value.workspace === "service");
// On a board being made, the first question also says whether its repository exists yet: a new
// project gets one made on GitHub, which is the same workspace with `creating` on.
const start = computed({
  get: () => (draft.value.workspace === "repo" && props.offerNewRepo && creating.value ? "new" : draft.value.workspace),
  set: (v) => {
    creating.value = v === "new";
    draft.value.workspace = v === "new" ? "repo" : v;
  },
});

const makingRepo = computed(() => props.offerNewRepo && creating.value);
const mainRepo = ref(null);
const addButton = ref(null);
const repoRows = new Map();
const triedSave = ref(false);
const repoKey = (repo) => repo.key ?? repo.name;

async function addRepo() {
  const key = Symbol();
  draft.value.repos.push({ ...repoDraft(), key, pending: true });
  await nextTick();
  repoRows.get(key)?.focusField();
}

async function removeRepo(repo) {
  if (!repo.pending && !window.confirm(`Remove ${repo.name} from this board? Machines stop cloning it, and its test command, preparation and deploy settings are forgotten.`)) return;
  draft.value.repos = draft.value.repos.filter((r) => r !== repo);
  await nextTick();
  addButton.value?.focus();
}

function changeRepoUrl(repo, url) {
  repo.repo_url = url;
  if (repo.pending && !repo.nameEdited) {
    const taken = new Set(draft.value.repos.filter((r) => r !== repo).map((r) => r.name.trim()));
    repo.name = repoNameFromUrl(url, taken);
  }
}

const urlError = (repo) => repo.repo_url.trim() ? "" : "Enter a repository URL.";
function nameError(repo) {
  if (!repo.pending) return "";
  const name = repo.name.trim();
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) return "Use 1 to 32 lowercase letters, digits or dashes, starting with a letter or digit.";
  if (draft.value.repos.find((r) => r.name.trim() === name) !== repo) return "This folder name is already in use.";
  return "";
}

const mainErrors = computed(() => triedSave.value && !makingRepo.value ? { url: urlError(draft.value) } : {});
const repoErrors = (repo) => triedSave.value ? { url: urlError(repo), name: nameError(repo) } : {};

function validateRepos() {
  if (files.value) return true;
  triedSave.value = true;
  if (mainErrors.value.url) {
    mainRepo.value?.focusField();
    return false;
  }
  for (const repo of draft.value.repos) {
    const { url, name } = repoErrors(repo);
    if (url || name) {
      repoRows.get(repoKey(repo))?.focusField(url ? "url" : "name");
      return false;
    }
  }
  triedSave.value = false;
  return true;
}

defineExpose({ validateRepos });

const addTarget = () => {
  draft.value.deploy_targets = [...(draft.value.deploy_targets || []), { kind: "static", instance: "" }];
};
const removeTarget = (i) => {
  draft.value.deploy_targets = draft.value.deploy_targets.filter((_, j) => j !== i);
};

</script>

<template>
  <fieldset class="stack" :disabled="disabled">
    <legend class="label">What does it work on?</legend>
    <label v-if="offerNewRepo" class="choice choice--block">
      <input v-model="start" type="radio" :name="`${idPrefix}-workspace`" value="new" />
      <span>
        A new project
        <span class="hint" style="display: block; margin: 0">
          One of your machines makes its repository on GitHub, and the first duty builds its first version from what you
          say it is below.
        </span>
      </span>
    </label>
    <label class="choice choice--block">
      <input v-model="start" type="radio" :name="`${idPrefix}-workspace`" value="repo" />
      <span>
        {{ offerNewRepo ? "A project in a repository it already has" : "A project in a repository" }}
        <span class="hint" style="display: block; margin: 0">Each duty is a change to the code, landed with git.</span>
      </span>
    </label>
    <label class="choice choice--block">
      <input v-model="start" type="radio" :name="`${idPrefix}-workspace`" value="files" />
      <span>
        One-off tasks — files in, files out
        <span class="hint" style="display: block; margin: 0">
          No repository. Attach what a task needs to its duty; the agent works in a folder of its own and puts what it
          makes back on the duty, ready to download.
        </span>
      </span>
    </label>
    <label class="choice choice--block">
      <input v-model="start" type="radio" :name="`${idPrefix}-workspace`" value="service" />
      <span>
        An account run through its MCP servers
        <span class="hint" style="display: block; margin: 0">
          A shop, a mailbox — anything with an MCP server. No repository: each duty is done in the account, and its outcome
          says what changed there. Files come back only when you need to download one.
        </span>
      </span>
    </label>
  </fieldset>

  <fieldset v-if="files" class="stack" :disabled="disabled">
    <legend class="label">What it is for</legend>
    <div class="field">
      <label :for="`${idPrefix}-desc`">About it <span class="muted">(optional)</span></label>
      <textarea
        :id="`${idPrefix}-desc`"
        v-model="draft.description"
        maxlength="8000"
        :placeholder="service ? 'Run our online shop: add products, answer customers, keep prices above cost.' : 'Office errands: PDFs to print, photos to resize, spreadsheets to tidy.'"
      />
      <p class="hint">Every agent on the board reads this{{ service ? " — it is the whole brief, so say what the account is for and what is theirs to do" : "" }}.</p>
    </div>
  </fieldset>

  <fieldset v-if="!files" class="stack" :disabled="disabled">
    <legend class="label">What kind of project is it?</legend>
    <div class="choices" role="radiogroup">
      <label v-for="t in PROJECT_TYPES" :key="t.key" class="choice">
        <input v-model="draft.type" type="radio" :name="`${idPrefix}-type`" :value="t.key" />
        {{ t.label }}
      </label>
    </div>
    <div v-if="draft.type === 'other'" class="field">
      <label :for="`${idPrefix}-other`">Describe it</label>
      <input :id="`${idPrefix}-other`" v-model="draft.type_other" maxlength="60" placeholder="Firmware, data pipeline, …" />
    </div>
    <div class="field">
      <label :for="`${idPrefix}-desc`">About it <span class="muted">(optional)</span></label>
      <textarea :id="`${idPrefix}-desc`" v-model="draft.description" maxlength="8000" placeholder="A music theory game for kids, built in Godot, web first." />
      <p class="hint">Every agent on the board reads this, and it shapes the rules and setup it writes.</p>
    </div>
  </fieldset>

  <fieldset v-if="!files" class="stack">
    <legend class="label">Repositories</legend>
    <RepoFields
      ref="mainRepo"
      :repo="draft"
      :id-prefix="idPrefix"
      :saved="mainSaved"
      :creating="makingRepo"
      :errors="mainErrors"
      :disabled="props.disabled"
      :read-only="readOnly"
      main
      @repo-url="draft.repo_url = $event"
    >
      <template #new-repo><slot name="new-repo" /></template>
      <template #deploy-targets>
        <fieldset class="stack">
          <legend class="label">What it may deploy to</legend>
          <p class="hint" style="margin: 0">
            Each altengine instance a session may deploy to, and as what: a <strong>static site</strong> (a built folder) or
            a <strong>functions</strong> instance (a bundled function). Nothing else can be deployed to. Once saved, connect
            each machine to altengine below: it signs in for exactly these, with write on each site and full on each
            functions instance.
          </p>
          <div v-for="(t, i) in draft.deploy_targets" :key="i" class="row">
            <label class="sr-only" :for="`${idPrefix}-target-${i}-kind`">Kind of target {{ i + 1 }}</label>
            <select :id="`${idPrefix}-target-${i}-kind`" v-model="t.kind" style="width: auto">
              <option value="static">Static site</option>
              <option value="functions">Functions</option>
              <option v-if="t.kind === 'any'" value="any">Either (set a kind)</option>
            </select>
            <label class="sr-only" :for="`${idPrefix}-target-${i}-name`">Instance name of target {{ i + 1 }}</label>
            <input :id="`${idPrefix}-target-${i}-name`" v-model="t.instance" class="mono" maxlength="60" placeholder="instance name" style="flex: 1; min-width: 8rem" />
            <button type="button" class="link small" @click="removeTarget(i)">Remove</button>
          </div>
          <div><button type="button" :disabled="(draft.deploy_targets || []).length >= 10" @click="addTarget">Add a target</button></div>
        </fieldset>
      </template>
      <template #deploy-secrets>
        <fieldset v-if="secrets" class="stack">
          <legend class="label">Secrets it needs</legend>
          <template v-if="secrets.length">
            <p :id="`${idPrefix}-deploy-secrets-hint`" class="hint" style="margin: 0">
              The session runs the deploy command with these, through <code class="mono">dutyboard with-secrets</code>.
              Up to {{ MAX_DEPLOY_SECRETS }}.
            </p>
            <div class="choices">
              <label v-for="s in secrets" :key="s.name" class="choice">
                <input
                  v-model="draft.deploy_secrets"
                  type="checkbox"
                  :value="s.name"
                  :disabled="secretsFull && !draft.deploy_secrets.includes(s.name)"
                  :aria-describedby="`${idPrefix}-deploy-secrets-hint`"
                />
                <span class="mono">{{ s.name }}</span>
              </label>
            </div>
          </template>
          <p v-else class="hint" style="margin: 0">
            This board has no secrets yet. Declare what the command needs under
            <button type="button" class="link" @click="emit('secrets-tab')">Secrets</button>, then pick them here.
          </p>
        </fieldset>
      </template>
    </RepoFields>
    <RepoFields
      v-for="(repo, i) in draft.repos"
      :key="repoKey(repo)"
      :ref="(row) => row ? repoRows.set(repoKey(repo), row) : repoRows.delete(repoKey(repo))"
      :repo="repo"
      :id-prefix="`${idPrefix}-repo-${i}`"
      :saved="!repo.pending"
      :errors="repoErrors(repo)"
      :disabled="props.disabled"
      :read-only="readOnly"
      @repo-url="changeRepoUrl(repo, $event)"
      @remove="removeRepo(repo)"
    />
    <div v-if="!readOnly">
      <button ref="addButton" type="button" :disabled="disabled || draft.repos.length >= 8" @click="addRepo">Add a repository</button>
      <p class="hint">Each duty starts in the main repository. Machines clone every repository and land changes in this order.</p>
    </div>
  </fieldset>

  <fieldset v-if="!files" class="stack" :disabled="disabled">
    <legend class="label">Once it deploys</legend>
    <label class="choice choice--block">
      <input v-model="draft.deploy_check_after" type="checkbox" :aria-describedby="`${idPrefix}-check-hint`" />
      <span>
        Check each deploy before a duty is done
        <span :id="`${idPrefix}-check-hint`" class="hint" style="display: block; margin: 0">
          After a duty's work lands and its deploy finishes, the agent that landed it is woken to check the deployed
          work. One more session per deploy.
        </span>
      </span>
    </label>
    <div v-if="notChecking.length" class="notice notice--warn" role="status">
      <p v-for="m in notChecking" :key="m.machine_id" style="margin: 0">
        <strong>{{ m.name }}</strong> runs an older dutyboard and completes duties without checking: update it.
      </p>
      <p style="margin: 0.4rem 0 0">On {{ notChecking.length === 1 ? "it" : "each" }}, run <code class="mono">{{ UPDATE_COMMAND }}</code></p>
    </div>
    <div v-if="draft.deploy_check_after" class="field">
      <label :for="`${idPrefix}-check-note`">What to check <span class="muted">(optional)</span></label>
      <textarea
        :id="`${idPrefix}-check-note`"
        v-model="draft.deploy_check_note"
        maxlength="1000"
        :aria-describedby="`${idPrefix}-check-note-hint`"
        placeholder="https://example.com/health shows the new version, and the sign-in page loads."
      />
      <p :id="`${idPrefix}-check-note-hint`" class="hint">
        Every agent on the board reads this. Name a board secret it needs; never paste one.
      </p>
    </div>
  </fieldset>

  <fieldset v-if="!files" class="stack" :disabled="disabled">
    <legend class="label">When a duty is done, its work is</legend>
    <label v-for="g in GIT_MODES" :key="g.key" class="choice choice--block">
      <input v-model="draft.git_mode" type="radio" :name="`${idPrefix}-git`" :value="g.key" />
      <span>{{ g.label }} <span class="hint" style="display: block; margin: 0">{{ g.hint }}</span></span>
    </label>
    <details class="stack">
      <summary>Commit author and SSH key <span class="muted small">(optional)</span></summary>
      <p class="hint">
        Set in each machine's clone of this board only. Left empty, commits are made as the machine's own git user,
        with its default key.
      </p>
      <div class="field">
        <label :for="`${idPrefix}-author`">Commit as (name)</label>
        <input :id="`${idPrefix}-author`" v-model="draft.git_author_name" maxlength="80" placeholder="the machine's git user.name" />
      </div>
      <div class="field">
        <label :for="`${idPrefix}-email`">Commit as (email)</label>
        <input :id="`${idPrefix}-email`" v-model="draft.git_author_email" type="email" maxlength="254" placeholder="the machine's git user.email" />
      </div>
      <div class="field">
        <label :for="`${idPrefix}-ssh`">SSH command</label>
        <input :id="`${idPrefix}-ssh`" v-model="draft.git_ssh_command" maxlength="300" class="mono" placeholder="ssh -i ~/.ssh/work_ed25519" />
        <p class="hint">For a board whose repository needs another key or account than the machine's default.</p>
      </div>
    </details>
    <p v-if="draft.git_mode === 'pr'" class="hint">
      Opening pull requests needs the GitHub CLI signed in on each machine (<code class="mono">gh auth login</code>).
      A machine without it says so here and takes no duties from this board.
    </p>
  </fieldset>

  <fieldset class="stack" :disabled="disabled">
    <legend class="label">New duties</legend>
    <div class="field">
      <label :for="`${idPrefix}-expire`">Once it is done</label>
      <select :id="`${idPrefix}-expire`" v-model.number="draft.expire_after_days">
        <option v-for="c in expiryChoices(draft.expire_after_days)" :key="c.days" :value="c.days">{{ c.label }}</option>
      </select>
      <p class="hint">
        What a new duty starts with. Whoever files one can still choose otherwise, and duties already on the board keep
        what they have.
      </p>
    </div>
  </fieldset>

  <fieldset class="stack" :disabled="disabled">
    <legend class="label">How agents run on it</legend>
    <AgentPriority v-model="draft" :machines="machines" :id-prefix="idPrefix" :disabled="disabled" />
    <div class="field">
      <label :for="`${idPrefix}-parallel`">Duties at once</label>
      <input :id="`${idPrefix}-parallel`" v-model.number="draft.parallel" type="number" min="1" max="10" />
      <p v-if="service" class="hint">Each duty works in a folder of its own, but they all change the same account: raise it only for duties that do not touch the same things.</p>
      <p v-else-if="files" class="hint">Each task works in a folder of its own, so several can run side by side.</p>
      <p v-else class="hint">
        Each duty works in its own git worktree, so several can run side by side. Start with 1, and raise it
        once the board has rules and a test command to check merges against.
      </p>
    </div>
    <div class="field">
      <label :for="`${idPrefix}-perm`">Permissions</label>
      <select :id="`${idPrefix}-perm`" v-model="draft.permission_mode" :aria-describedby="effects.length ? `${idPrefix}-perm-effects` : undefined">
        <option v-for="p in modes" :key="p.key" :value="p.key">{{ p.label }}</option>
      </select>
      <div v-if="effects.length" :id="`${idPrefix}-perm-effects`" class="hint">
        <p style="margin: 0">With each agent this board may use:</p>
        <ul style="margin: 0.25rem 0 0; padding-left: 1.25rem">
          <li v-for="e in effects" :key="e.agent"><strong>{{ e.label }}</strong> — {{ e.text }}</li>
        </ul>
      </div>
    </div>
    <div class="field">
      <label :for="`${idPrefix}-minutes`">Session limit, in minutes</label>
      <input :id="`${idPrefix}-minutes`" v-model.number="draft.session_minutes" type="number" min="5" max="600" />
    </div>
    <div class="field">
      <label :for="`${idPrefix}-duty-hours`">Agent time one duty may use before you are asked, in hours</label>
      <input :id="`${idPrefix}-duty-hours`" v-model.number="draft.duty_hours" type="number" min="0" max="100" step="0.5" />
      <p class="hint">
        Every session on the duty, by every role, added up. Past it the duty waits in Needs you; answering lets it go on for as long again.
        0 is no limit.
      </p>
    </div>
    <div class="field">
      <label :for="`${idPrefix}-instr`">Anything else agents should always know <span class="muted">(optional)</span></label>
      <textarea :id="`${idPrefix}-instr`" v-model="draft.instructions" maxlength="4000" placeholder="Deploy only after the owner says so. Screens must fit a 320px phone." />
    </div>
  </fieldset>

  <McpServers v-if="mcp" v-model="draft" :id-prefix="idPrefix" :disabled="disabled" />
</template>
