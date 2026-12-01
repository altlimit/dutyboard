<script setup>
// The MCP servers a board's sessions get: part of the board's profile, edited on its own tab in board
// settings and inline when a board is made (where a board run through its MCP servers needs one).
//
// Each secret name is a row. Board settings fills the `secret` slot under it with where the value
// stands on the person's machines; that slot stays usable when the form is read-only (`disabled`), since
// a member sets values on machines of their own without editing the board.
import { computed, reactive } from "vue";
import { mcpServerDraft } from "../lib/runners.js";
import { addSecretName, removeSecretName, secretNames } from "../lib/secrets.js";

const draft = defineModel({ type: Object, required: true });
// `titled`: the page already headed it "MCP servers", so the fieldset's own legend is for screen readers only.
defineProps({ idPrefix: { type: String, default: "pf" }, disabled: { type: Boolean, default: false }, titled: { type: Boolean, default: false } });

const service = computed(() => draft.value.workspace === "service");

// Each server is a card that shows one line until opened. One just added opens, since it is empty.
const open = reactive(new WeakSet());
const toggle = (s) => (open.has(s) ? open.delete(s) : open.add(s));
const addServer = () => {
  const s = reactive(mcpServerDraft());
  open.add(s);
  draft.value.mcp_servers = [...(draft.value.mcp_servers || []), s];
};
const removeServer = (i) => {
  draft.value.mcp_servers = draft.value.mcp_servers.filter((_, j) => j !== i);
};

// What is typed in each server's "add a secret" field, and why it was not added, by server.
const adding = reactive(new WeakMap());
const addError = reactive(new WeakMap());
function addSecret(s) {
  const out = addSecretName(s.secrets, adding.get(s), { header: s.kind === "url" });
  addError.set(s, out.error || "");
  if (out.error) return;
  s.secrets = out.text;
  adding.set(s, "");
}
const removeSecret = (s, name) => (s.secrets = removeSecretName(s.secrets, name));

const lines = (text) => String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
/** The closed card's line: where it runs, and what it asks for. */
function summary(s) {
  const where = s.kind === "url" ? s.url : [s.command, ...lines(s.args)].join(" ");
  const secrets = lines(s.secrets).length;
  const tools = lines(s.tools).length;
  return [where || "not set up yet", secrets ? plural(secrets, "secret", "secrets") : "", tools ? plural(tools, "tool", "tools") : "all tools"].filter(Boolean);
}
</script>

<template>
  <fieldset class="stack">
    <legend :class="titled ? 'sr-only' : 'label'">MCP servers <span v-if="!service" class="muted">(optional)</span></legend>
    <p v-if="service" class="hint">
      <strong>The account's server goes here</strong> — it is how the board's sessions reach it, and the board needs at least
      one. A machine missing a server's secrets takes none of this board's duties until they are set.
    </p>
    <p class="hint">
      More tools for this board's sessions — a browser to take screenshots with, an issue tracker, docs. Each machine
      starts or connects to them for every duty it works here. Only what you list is connected, and only the tools
      you name, if you name any.
    </p>
    <p class="hint">
      <strong>Nothing here is private:</strong> everyone on the board can read it. Name a server's credentials under
      secrets; each machine gets their values separately, encrypted for that machine alone — from board settings or the
      Machines page once the board is saved, or on the machine with <code class="mono">dutyboard --mcp-secrets</code>.
    </p>
    <div v-for="(s, i) in draft.mcp_servers" :key="i" class="mcp-server" :class="{ 'mcp-server--open': open.has(s) }">
      <button
        type="button"
        class="mcp-server__head"
        :aria-expanded="open.has(s)"
        :aria-controls="`${idPrefix}-mcp-${i}-body`"
        @click="toggle(s)"
      >
        <svg class="mcp-server__chevron" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
        <span class="mcp-server__title">
          <strong class="mono">{{ s.name || "New server" }}</strong>
          <span class="badge">{{ s.kind === "url" ? "URL" : "Command" }}</span>
        </span>
        <span class="mcp-server__summary small muted">
          <span v-for="(part, j) in summary(s)" :key="j" :class="{ mono: j === 0 }">{{ part }}</span>
        </span>
      </button>
      <div v-if="open.has(s)" :id="`${idPrefix}-mcp-${i}-body`" class="mcp-server__body stack">
        <fieldset :disabled="disabled" class="stack">
          <div class="field">
            <label :for="`${idPrefix}-mcp-${i}-name`">Name</label>
            <input :id="`${idPrefix}-mcp-${i}-name`" v-model="s.name" required maxlength="32" class="mono" placeholder="playwright" pattern="[a-z0-9][a-z0-9\-]*" />
          </div>
          <div class="choices" role="radiogroup" :aria-label="`How ${s.name || 'this server'} runs`">
            <label class="choice"><input v-model="s.kind" type="radio" :name="`${idPrefix}-mcp-${i}-kind`" value="command" /> A command each machine starts</label>
            <label class="choice"><input v-model="s.kind" type="radio" :name="`${idPrefix}-mcp-${i}-kind`" value="url" /> A URL to connect to</label>
          </div>
          <template v-if="s.kind === 'command'">
            <div class="field">
              <label :for="`${idPrefix}-mcp-${i}-cmd`">Command</label>
              <input :id="`${idPrefix}-mcp-${i}-cmd`" v-model="s.command" required maxlength="200" class="mono" placeholder="npx" />
            </div>
            <div class="field">
              <label :for="`${idPrefix}-mcp-${i}-args`">Arguments <span class="muted">(one per line)</span></label>
              <textarea :id="`${idPrefix}-mcp-${i}-args`" v-model="s.args" class="mono" rows="2" placeholder="@playwright/mcp@latest" />
            </div>
            <div class="field">
              <label :for="`${idPrefix}-mcp-${i}-env`">Settings <span class="muted">(KEY=value per line, not secrets)</span></label>
              <textarea :id="`${idPrefix}-mcp-${i}-env`" v-model="s.env" class="mono" rows="2" placeholder="BROWSER=chromium" />
            </div>
          </template>
          <div v-else class="field">
            <label :for="`${idPrefix}-mcp-${i}-url`">URL</label>
            <input :id="`${idPrefix}-mcp-${i}-url`" v-model="s.url" required maxlength="500" class="mono" placeholder="https://mcp.example.com/mcp" />
          </div>
        </fieldset>
        <section class="field" :aria-labelledby="`${idPrefix}-mcp-${i}-secrets-h`">
          <h3 :id="`${idPrefix}-mcp-${i}-secrets-h`" class="label" style="margin: 0 0 0.25rem">Secrets</h3>
          <p class="hint" style="margin: 0 0 0.4rem">
            {{ s.kind === "url" ? "Headers sent to the server." : "Environment variables the command gets." }}
            Only their names are kept here. A machine without their values leaves the server out.
          </p>
          <ul v-if="secretNames(s.secrets).length" class="mcp-secrets">
            <li v-for="n in secretNames(s.secrets)" :key="n" class="mcp-secret">
              <div class="mcp-secret__line">
                <span class="mono mcp-secret__name">{{ n }}</span>
                <button type="button" class="link small" :disabled="disabled" @click="removeSecret(s, n)">Remove<span class="sr-only">&nbsp;{{ n }}</span></button>
              </div>
              <slot name="secret" :server="s" :secret="n" />
            </li>
          </ul>
          <p v-else class="small muted" style="margin: 0">None.</p>
          <div class="row mcp-secret__add">
            <label class="sr-only" :for="`${idPrefix}-mcp-${i}-secret-new`">New secret name for {{ s.name || "this server" }}</label>
            <input
              :id="`${idPrefix}-mcp-${i}-secret-new`"
              :value="adding.get(s) || ''"
              :disabled="disabled"
              class="mono"
              maxlength="64"
              autocomplete="off"
              spellcheck="false"
              :placeholder="s.kind === 'url' ? 'Authorization' : 'GITHUB_TOKEN'"
              :aria-invalid="addError.get(s) ? 'true' : undefined"
              :aria-describedby="addError.get(s) ? `${idPrefix}-mcp-${i}-secret-err` : undefined"
              @input="adding.set(s, $event.target.value)"
              @keydown.enter.prevent="addSecret(s)"
            />
            <button type="button" :disabled="disabled || !(adding.get(s) || '').trim()" @click="addSecret(s)">Add<span class="sr-only"> a secret to {{ s.name || "this server" }}</span></button>
          </div>
          <p v-if="addError.get(s)" :id="`${idPrefix}-mcp-${i}-secret-err`" class="small" role="alert" style="margin: 0.25rem 0 0; color: var(--danger)">{{ addError.get(s) }}</p>
        </section>
        <fieldset :disabled="disabled" class="stack">
          <div class="field">
            <label :for="`${idPrefix}-mcp-${i}-tools`">Tools agents may use <span class="muted">(one per line; empty for all)</span></label>
            <textarea :id="`${idPrefix}-mcp-${i}-tools`" v-model="s.tools" class="mono" rows="2" placeholder="browser_navigate&#10;browser_take_screenshot" />
          </div>
          <div class="field">
            <label :for="`${idPrefix}-mcp-${i}-note`">What it is for</label>
            <input :id="`${idPrefix}-mcp-${i}-note`" v-model="s.note" maxlength="300" placeholder="Screenshots of every visual change, attached to the duty" />
            <p class="hint">Agents read this to know when to reach for it.</p>
          </div>
          <div class="row">
            <button type="button" @click="removeServer(i)">Remove {{ s.name || "this server" }}</button>
          </div>
        </fieldset>
      </div>
    </div>
    <div class="row">
      <button type="button" :disabled="disabled || (draft.mcp_servers || []).length >= 8" @click="addServer">Add an MCP server</button>
    </div>
  </fieldset>
</template>

<style scoped>
.mcp-server { border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.mcp-server + .mcp-server { margin-top: 0.75rem; }
button.mcp-server__head {
  display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 0.2rem 0.6rem;
  width: 100%; padding: 0.8rem 0.9rem; margin: 0; border: 0; border-radius: var(--radius);
  background: none; color: inherit; font: inherit; text-align: left;
}
button.mcp-server__head:hover:not(:disabled) { background: var(--surface-2); }
.mcp-server__chevron { grid-row: span 2; color: var(--text-dim); transition: transform 0.15s ease; }
.mcp-server--open .mcp-server__chevron { transform: rotate(90deg); }
.mcp-server__title { display: flex; align-items: center; gap: 0.5rem; min-width: 0; }
.mcp-server__summary { display: flex; flex-wrap: wrap; gap: 0 0.5rem; min-width: 0; }
.mcp-server__summary > span { overflow-wrap: anywhere; }
.mcp-server__summary > span + span::before { content: "·"; margin-right: 0.5rem; }
.mcp-server__body { padding: 0 0.9rem 0.9rem 2.6rem; }
@media (max-width: 700px) { .mcp-server__body { padding-left: 0.9rem; } }
.mcp-secrets { list-style: none; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: 8px; }
.mcp-secret { padding: 0.5rem 0.7rem; }
.mcp-secret + .mcp-secret { border-top: 1px solid var(--border); }
.mcp-secret__line { display: flex; align-items: baseline; justify-content: space-between; gap: 0.6rem; }
.mcp-secret__name { overflow-wrap: anywhere; min-width: 0; }
.mcp-secret__add { margin-top: 0.5rem; }
.mcp-secret__add input { flex: 1 1 12rem; width: auto; min-width: 0; }
</style>
