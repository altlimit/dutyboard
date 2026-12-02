<script setup>
import { computed } from "vue";
import AgentPriority from "./AgentPriority.vue";
import McpServers from "./McpServers.vue";
import { expiryChoices } from "../lib/duties.js";
import { DEPLOY_METHODS, GIT_MODES, PROJECT_TYPES, noRepo, availableOptions, permissionEffects, permissionModes } from "../lib/runners.js";

// The questions a board is created with, and edited with later: what the project is, how its work
// lands, and how agents run on it. The model is a draft from lib/runners.js `profileDraft`; the
// parent sends `profilePayload(draft)` to the function.
//
// `idPrefix` keeps label/input ids unique when the form could appear twice on one page.

const draft = defineModel({ type: Object, required: true });
// `offerNewRepo`, on a board being made: its repository can be a new one, made on GitHub by one of your
// machines, instead of a URL. The parent fills the `new-repo` slot with what to make and binds `creating`.
const creating = defineModel("creating", { type: Boolean, default: false });
const props = defineProps({ machines: { type: Array, default: () => [] }, idPrefix: { type: String, default: "pf" }, disabled: { type: Boolean, default: false }, offerNewRepo: { type: Boolean, default: false }, mcp: { type: Boolean, default: true } });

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

const addRepo = () => {
  draft.value.repos = [...(draft.value.repos || []), { name: "", repo_url: "", default_branch: "", test_command: "" }];
};
const removeRepo = (i) => {
  draft.value.repos = draft.value.repos.filter((_, j) => j !== i);
};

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

  <fieldset v-if="!files" class="stack" :disabled="disabled">
    <legend class="label">{{ offerNewRepo && creating ? "Its new repository" : "Where the code is" }}</legend>
    <slot v-if="offerNewRepo && creating" name="new-repo" />
    <div v-else class="field">
      <label :for="`${idPrefix}-repo`">Repository URL</label>
      <input :id="`${idPrefix}-repo`" v-model="draft.repo_url" required maxlength="500" placeholder="git@github.com:you/project.git" />
      <p class="hint">
        Each machine working the board keeps its own clone of this, in its projects folder — your own checkout
        is never touched. Change it and machines clone the new one; duties already under way finish where they
        started.
      </p>
    </div>
    <div v-if="!(offerNewRepo && creating)" class="field">
      <label :for="`${idPrefix}-branch`">Main branch <span class="muted">(optional)</span></label>
      <input :id="`${idPrefix}-branch`" v-model="draft.default_branch" maxlength="100" placeholder="the repository's default" />
    </div>
    <div class="field">
      <label :for="`${idPrefix}-stack`">Stack <span class="muted">(optional, comma-separated)</span></label>
      <input :id="`${idPrefix}-stack`" v-model="draft.stack" placeholder="Godot 4, GDScript, Playwright" />
      <p v-if="offerNewRepo && creating" class="hint">The new project is built on this. Left empty, its first duty chooses.</p>
    </div>
    <div class="field">
      <label :for="`${idPrefix}-test`">Test command <span class="muted">(optional)</span></label>
      <input :id="`${idPrefix}-test`" v-model="draft.test_command" maxlength="500" class="mono" placeholder="npm test" />
      <p class="hint">Run before any work lands. Setup fills this in when it finds one.</p>
    </div>
    <fieldset class="stack">
      <legend class="label">More repositories <span class="muted">(optional)</span></legend>
      <p class="hint" style="margin: 0">
        For a project spread over several repositories — an app, its CLI, its site. The one above is the main repository,
        where every duty starts; a duty opens any of these when it needs to, on the same branch, and its work in all of
        them lands together, in this order. Machines clone every one.
      </p>
      <div v-for="(r, i) in draft.repos" :key="i" class="stack mcp-server">
        <div class="row">
          <div class="field" style="flex: 1; min-width: 8rem; margin: 0">
            <label :for="`${idPrefix}-repo-${i}-name`">Name</label>
            <input :id="`${idPrefix}-repo-${i}-name`" v-model="r.name" required maxlength="32" class="mono" placeholder="cli" pattern="[a-z0-9][a-z0-9\-]*" />
          </div>
          <div class="field" style="flex: 3; min-width: 12rem; margin: 0">
            <label :for="`${idPrefix}-repo-${i}-url`">Repository URL</label>
            <input :id="`${idPrefix}-repo-${i}-url`" v-model="r.repo_url" required maxlength="500" class="mono" placeholder="git@github.com:you/project-cli.git" />
          </div>
        </div>
        <div class="row">
          <div class="field" style="flex: 1; min-width: 8rem; margin: 0">
            <label :for="`${idPrefix}-repo-${i}-branch`">Main branch <span class="muted">(optional)</span></label>
            <input :id="`${idPrefix}-repo-${i}-branch`" v-model="r.default_branch" maxlength="100" placeholder="its default" />
          </div>
          <div class="field" style="flex: 3; min-width: 12rem; margin: 0">
            <label :for="`${idPrefix}-repo-${i}-test`">Test command <span class="muted">(optional)</span></label>
            <input :id="`${idPrefix}-repo-${i}-test`" v-model="r.test_command" maxlength="500" class="mono" placeholder="run from that repository's root" />
          </div>
        </div>
        <div><button type="button" class="link small" @click="removeRepo(i)">Remove {{ r.name || "this repository" }}</button></div>
      </div>
      <div><button type="button" :disabled="(draft.repos || []).length >= 8" @click="addRepo">Add a repository</button></div>
    </fieldset>
  </fieldset>

  <fieldset v-if="!files" class="stack" :disabled="disabled">
    <legend class="label">When a duty is done, its work is</legend>
    <label v-for="g in GIT_MODES" :key="g.key" class="choice choice--block">
      <input v-model="draft.git_mode" type="radio" :name="`${idPrefix}-git`" :value="g.key" />
      <span>{{ g.label }} <span class="hint" style="display: block; margin: 0">{{ g.hint }}</span></span>
    </label>
    <div class="field">
      <label :for="`${idPrefix}-deploy`">And it ships by</label>
      <select :id="`${idPrefix}-deploy`" v-model="draft.deploy_method">
        <option v-for="d in DEPLOY_METHODS" :key="d.key" :value="d.key">{{ d.label }}</option>
      </select>
    </div>
    <div v-if="draft.deploy_method === 'ci' || draft.deploy_method === 'ci-dispatch'" class="field">
      <label :for="`${idPrefix}-wf`">Workflow file</label>
      <input :id="`${idPrefix}-wf`" v-model="draft.deploy_workflow" class="mono" placeholder="deploy.yml" />
    </div>
    <fieldset v-if="draft.deploy_method === 'altengine'" class="stack">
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
    <div v-if="draft.deploy_method === 'command'" class="field">
      <label :for="`${idPrefix}-cmd`">Deploy command</label>
      <input :id="`${idPrefix}-cmd`" v-model="draft.deploy_command" class="mono" placeholder="npm run deploy" />
    </div>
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
