<script setup>
import DutyLink from "../components/DutyLink.vue";
import { computed, nextTick, onMounted, onUnmounted, ref } from "vue";
import { useRoute } from "vue-router";
import { api } from "../lib/altengine.js";
import { config } from "../config.js";
import { ago } from "../lib/duties.js";
import MachineAgents from "../components/MachineAgents.vue";
import MachineSecrets from "../components/MachineSecrets.vue";
import DutyDrawer from "../components/DutyDrawer.vue";
import PairMachine from "../components/PairMachine.vue";
import SidePanel from "../components/SidePanel.vue";
import { useDutyPanel, useDutyWrites } from "../lib/useDutyPanel.js";
import { AGENTS, runnerLimited, runStateLabel, readinessStatus } from "../lib/runners.js";
import { boardSecretEntries, machineSecrets } from "../lib/secrets.js";
import { toastError, toastOk } from "../lib/toast.js";
import { CONSOLE_VERSION, deployLink, differs, releaseStatus, serviceVersion } from "../lib/version.js";

// Your machines: the computers running `dutyboard` for you, what each is working on, and the
// controls that are the program's settings — there is no settings file to edit on the machine.

const machines = ref([]);
const boards = ref([]);
const loading = ref(true);
// Why the list could not be read. What an action did, or why it failed, goes to the toast instead.
const loadError = ref("");
const busy = ref(false);
const setupFor = ref({}); // machine_id → { project_id, path }

// Console and function are one product; machines have an independent release stream.
const boardVersion = ref("");
const release = ref(null);
const mismatch = computed(() => differs(CONSOLE_VERSION, boardVersion.value));

const consoleVersion = CONSOLE_VERSION;

// Pairing opens in a panel over the page; a machine paired there shows up in the list behind it.
const pairing = ref(false);
// Approving a code does not make the machine yet: the machine does, a few seconds later, when it next
// asks whether it was approved. So the list is read again until a new one arrives, which is then opened.
let waitTimer = null;
function awaitPaired() {
  const known = new Set(machines.value.map((m) => m.machine_id));
  let tries = 0;
  clearInterval(waitTimer);
  waitTimer = setInterval(async () => {
    tries += 1;
    await load({ quiet: true });
    const fresh = machines.value.find((m) => !known.has(m.machine_id));
    if (fresh || tries >= 30) clearInterval(waitTimer);
    if (fresh) {
      expanded.value = { ...expanded.value, [fresh.machine_id]: true };
      chosenTab.value = { ...chosenTab.value, [fresh.machine_id]: "ready" };
    }
  }, 2000);
}

// `dutyboard` in a terminal ends by opening this page on the machine it just set up: #/machines?setup=<id>.
const route = useRoute();
// The duty a machine is running, read over the Machines page.
const { reading, closeDuty } = useDutyPanel();
const focus = computed(() => String(route.query.setup || ""));

// Each machine is a line until opened, and opened its details are in tabs rather than one long page.
const expanded = ref(focus.value ? { [focus.value]: true } : {}); // machine_id → open
const toggle = (m) => (expanded.value = { ...expanded.value, [m.machine_id]: !expanded.value[m.machine_id] });
const chosenTab = ref({}); // machine_id → tab key
const machineTabs = (m) => [
  { key: "ready", label: "Checklist", count: m.readiness ? waitingOn(m).length : 0, alert: !!(m.readiness && waitingOn(m).length) },
  { key: "boards", label: "Boards", count: m.links.length, alert: m.links.some((l) => l.problem) },
  // Only once a board it works names a secret: the machine reports none before that.
  ...(secretsOf(m) ? [{ key: "secrets", label: "Secrets", count: secretsOf(m).lacking, alert: secretsOf(m).lacking > 0 }] : []),
  { key: "agents", label: "Agents" },
  { key: "settings", label: "Settings" },
];
/** The tab a machine opens on: its checklist while something there is to fix, else its boards. A tab
 *  chosen earlier that has since gone (Secrets, once no board names one) falls back the same way. */
function tabOf(m) {
  const chosen = chosenTab.value[m.machine_id];
  if (chosen && machineTabs(m).some((t) => t.key === chosen)) return chosen;
  return focus.value === m.machine_id || (m.readiness && waitingOn(m).length) ? "ready" : "boards";
}
function selectTab(m, key, { focus: move = false } = {}) {
  chosenTab.value = { ...chosenTab.value, [m.machine_id]: key };
  if (move) nextTick(() => document.getElementById(`mtab-${m.machine_id}-${key}`)?.focus());
}
function tabKey(m, event) {
  const keys = machineTabs(m).map((t) => t.key);
  const at = keys.indexOf(tabOf(m));
  const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: keys.length - 1 }[event.key];
  if (to === undefined) return;
  event.preventDefault();
  selectTab(m, keys[(to + keys.length) % keys.length], { focus: true });
}
const running = (m) => m.links.reduce((n, l) => n + l.runs.length, 0);
/**
 * The secrets its boards name, as `{ missing, stored }` for their MCP servers', `board` for their own
 * (`[{ board, name, as, set }]`) and how many it `lacking` of both; null when none do.
 */
const secretsOf = (m) => {
  const mcp = machineSecrets(m) || { missing: [], stored: [] };
  const board = boardSecretEntries(m) || [];
  if (!mcp.missing.length && !mcp.stored.length && !board.length) return null;
  return { ...mcp, board, lacking: mcp.missing.length + board.filter((s) => !s.set).length };
};
/** Secrets sent to a machine are carried by requests of these kinds, followed like an install or a sign-in. */
const SECRET_KINDS = ["mcp_secrets", "board_secrets"];
const followed = (r) => r.kind === "install_tool" || r.kind === "sign_in" || SECRET_KINDS.includes(r.kind);

// What duties need from a machine, as it last said: the items its boards wait on first, then the rest.
const readiness = (m) => (m.readiness && m.readiness.items) || [];
const waitingOn = (m) => readiness(m).filter((it) => it.needed && it.state === "todo");
const shown = (m) => {
  const items = readiness(m);
  // With no board on it yet, every agent is worth seeing: the first board picks one.
  if (!m.links.length) return items;
  return items.filter((it) => it.needed || it.state === "ok" || AGENTS.some((a) => a.key === it.key));
};
const unneeded = (m) => (m.links.length ? readiness(m).filter((it) => !it.needed && it.state !== "ok" && !AGENTS.some((a) => a.key === it.key)) : []);

// Installs and sign-ins asked for from here, followed until they finish: an open one shows on its
// checklist line — the link to open, the code to enter, a field for what to paste back.
// One that finishes stays here, marked, until a read of the machines shows what it changed.
const following = ref({}); // request_id → request (+ finished_at, once done or failed)
const isOpen = (r) => !!r && (r.status === "pending" || r.status === "running");
const toolRequest = (m, key) => {
  const mine = Object.values(following.value).filter((r) => r.machine_id === m.machine_id && r.tool === key);
  return mine.find(isOpen) || mine[0] || (m.requests || []).find((r) => r.tool === key && followed(r));
};
/** What a finished request did, as its checklist line says it until it is dropped. */
const finishedLabel = (r) => (r.status === "done" ? `Done: ${r.result}.` : r.result || "It did not work.");
// A machine reports what a request changed on its next readiness check, a moment after the request
// itself finishes: the line says Done until a read started that long after shows it.
const SETTLE_MS = 2500;
// A finished install or sign-in whose item still reads as to-do is held this long at most.
const SETTLE_MAX_MS = 15_000;
/** Whether a finished request can go, given a read of the machines that started at `startedAt`. */
function settled(r, startedAt) {
  const waited = startedAt - r.finished_at;
  if (waited < SETTLE_MS) return false;
  if (r.status !== "done" || waited >= SETTLE_MAX_MS) return true;
  const m = machines.value.find((mm) => mm.machine_id === r.machine_id);
  const item = m && readiness(m).find((it) => it.key === r.tool);
  return !item || item.state !== "todo";
}
// request_id → how many times it was changed here; a poll that read it before a change does not undo it.
const edits = {};
/** What a request under way is doing, as its checklist line says it. */
const workLabel = (r) => ({ install_tool: "Installing", mcp_secrets: "Storing them", board_secrets: "Storing them" })[r.kind] || "Signing in";
/** Secrets sent from here are followed like an install or a sign-in, until the machine says they are stored. */
function secretsRequested(m, request) {
  following.value = { ...following.value, [request.request_id]: request };
  toastOk(`Sent to ${m.name}, encrypted. It says here when they are stored.`);
}
const pasted = ref({}); // request_id → value
const openSetups = (m) => (m.requests || []).filter((r) => r.kind === "setup" || r.kind === "create_repo");

async function toolWork(m, it, kind) {
  const verb = kind === "install_tool" ? "Install" : it.key === "deploy_key" ? "Connect altengine for" : "Sign in to";
  if (kind === "install_tool" && !confirm(`Install ${it.label} on ${m.name}? It runs ${it.label}'s own installer there, as you.`)) return;
  busy.value = true;
  try {
    const { request } = await api("/machine/request", { machine_id: m.machine_id, kind, tool: it.key });
    following.value = { ...following.value, [request.request_id]: request };
    toastOk(`${verb} ${it.label}: asked ${m.name}.${kind === "sign_in" ? " The link to open shows here in a moment." : ""}`);
  } catch (err) {
    toastError(err);
  } finally {
    busy.value = false;
  }
}

async function sendInput(r) {
  const value = (pasted.value[r.request_id] || "").trim();
  if (!value) return;
  busy.value = true;
  try {
    await api("/machine/request/input", { request_id: r.request_id, value });
    pasted.value = { ...pasted.value, [r.request_id]: "" };
    const now = following.value[r.request_id] || r;
    edits[r.request_id] = (edits[r.request_id] || 0) + 1;
    following.value = { ...following.value, [r.request_id]: { ...now, prompt: { ...now.prompt, needs_input: false, message: "Sent — signing in…" } } };
  } catch (err) {
    toastError(err);
  } finally {
    busy.value = false;
  }
}

let polling = false;
async function follow() {
  const open = Object.values(following.value).filter(isOpen);
  if (!open.length || polling) return;
  polling = true;
  const read = await Promise.all(
    open.map(async (r) => {
      const at = edits[r.request_id] || 0;
      try {
        const { request } = await api("/machine/request/get", { request_id: r.request_id });
        return { id: r.request_id, at, request };
      } catch {
        return null; // the next pass tries again
      }
    }),
  ).finally(() => (polling = false));
  // Merged into the requests as they are now, not as they were when the reads went out: one changed
  // here meanwhile (a code just sent) keeps that change until the next pass reads it again.
  const next = { ...following.value };
  let finished = false;
  for (const got of read) {
    if (!got) continue;
    const { id, at, request } = got;
    const now = next[id];
    if (!now || !isOpen(now) || (edits[id] || 0) !== at) continue;
    // A value just sent is not shown as asked for again while the machine picks it up.
    if (now.prompt && now.prompt.message === "Sent — signing in…" && request.prompt && request.prompt.needs_input) request.prompt = now.prompt;
    if (request.status === "done" || request.status === "failed") {
      finished = true;
      if (request.status === "done") toastOk(`Done: ${request.result}.`);
      else toastError(request.result || "It did not work.");
      next[id] = { ...request, finished_at: Date.now() };
    } else {
      next[id] = request;
    }
  }
  following.value = next;
  if (finished) setTimeout(() => load({ quiet: true }), SETTLE_MS);
}

function checkAgain(m) {
  act(() => api("/machines/retry", { machine_id: m.machine_id }), `Asked ${m.name} to check again — its answer shows here in a few seconds.`);
  setTimeout(() => load({ quiet: true }), 8000);
}

/** A duty deleted in the panel: gone from the runs the machines last reported, which name it until they report again. */
function dropRun(dutyId) {
  for (const m of machines.value) for (const l of m.links) l.runs = l.runs.filter((r) => r.duty_id !== dutyId);
}

/** A duty changed in the panel — cancelled, say, so a machine stops it: read what the machines report. */
const rereadRuns = () => load({ quiet: true });
useDutyWrites({ changed: rereadRuns, deleted: dropRun });

let loadSeq = 0;
let latest = null;
/** Read the machines and boards. Quiet keeps what is on screen until the answer replaces it. */
function load(opts) {
  latest = read(opts);
  return latest;
}
async function read({ quiet = false } = {}) {
  const seq = ++loadSeq;
  const startedAt = Date.now();
  if (!quiet) loading.value = true;
  try {
    const [m, b] = await Promise.all([api("/machines/list"), api("/projects/list")]);
    // A read overtaken by a later one — the 10 s refresh by an action's — would put back what the
    // action changed: wait for the later one instead.
    if (seq !== loadSeq) return latest;
    loadError.value = "";
    machines.value = m.machines || [];
    boards.value = [...(b.projects || []), ...(b.shared || [])];
    // An install or sign-in already under way — asked for in another tab, or before a reload — is
    // followed like one asked for here. One finished here goes once this read shows what it changed.
    const next = { ...following.value };
    let changed = false;
    for (const [id, r] of Object.entries(next)) {
      if (r.finished_at && settled(r, startedAt)) {
        delete next[id];
        changed = true;
      }
    }
    for (const mm of machines.value) {
      for (const r of mm.requests || []) {
        if (followed(r) && !following.value[r.request_id]) {
          next[r.request_id] = r;
          changed = true;
        }
      }
    }
    if (changed) following.value = next;
  } catch (err) {
    if (seq === loadSeq) loadError.value = err.message;
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

/** Run a write, then read what it changed — quietly: open tabs, drafts and focus stay — then say so. */
async function act(fn, message) {
  busy.value = true;
  try {
    await fn();
    await load({ quiet: true });
    if (message) toastOk(message);
    return true;
  } catch (err) {
    toastError(err);
    return false;
  } finally {
    busy.value = false;
  }
}

const update = (m, change, message) => act(() => api("/machines/update", { machine_id: m.machine_id, ...change }), message);

function revoke(m) {
  if (!confirm(`Revoke ${m.name}? It stops working at once and forgets every board. Running it again pairs it as a new machine.`)) return;
  act(() => api("/machines/revoke", { machine_id: m.machine_id }), `${m.name} is revoked.`);
}

function retry(m, link) {
  act(
    () => api("/machines/retry", { machine_id: m.machine_id, project_id: link.project_id, reset_limits: runnerLimited(link) }),
    runnerLimited(link) ? `Retry saved for ${m.name}. It will clear this board's model cooldowns on its next check.` : `Asked ${m.name} to check ${link.project_id} again — its answer shows here in a few seconds.`,
  );
  setTimeout(() => load({ quiet: true }), 8000);
}

function unlink(m, link) {
  if (!confirm(`Take ${m.name} off ${link.project_id}? Duties it is working on there stay held until it is linked again or someone moves them.`)) return;
  act(() => api("/machines/unlink", { machine_id: m.machine_id, project_id: link.project_id }), `${m.name} no longer works ${link.project_id}.`);
}

async function requestSetup(m) {
  const project = draft(m).project_id;
  const ok = await act(
    () => api("/machine/request", { machine_id: m.machine_id, project_id: project }),
    `Asked ${m.name} to work ${project}. If it is online it clones the repository and starts within a minute.`,
  );
  // A failed ask keeps the board chosen, to try again.
  if (ok) setupFor.value = { ...setupFor.value, [m.machine_id]: { project_id: "", path: "" } };
}

/** A setting saved as it changes. Its field is bound one way, so it is set back to what is saved after. */
async function saveSetting(m, field, value, el) {
  await update(m, { [field]: value }, "Saved.");
  const saved = machines.value.find((mm) => mm.machine_id === m.machine_id) || m;
  el.value = saved[field];
}

const draft = (m) => (setupFor.value[m.machine_id] ||= { project_id: "", path: "" });
const unlinkedBoards = (m) => boards.value.filter((b) => !m.links.some((l) => l.project_id === b.project_id));

// Said on the button that copied, beside what was copied.
const copied = ref("");
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    copied.value = text;
    setTimeout(() => copied.value === text && (copied.value = ""), 1500);
  } catch {
    toastError("Could not copy — select it on screen instead.");
  }
}

// Machines span boards, and a person watches this page rather than one board's channel, so it
// re-reads on a short interval while it is open — and only while the tab is visible.
let timer = null;
onMounted(async () => {
  await load();
  if (focus.value) {
    await nextTick();
    document.getElementById(`machine-${focus.value}`)?.scrollIntoView({ block: "start" });
  }
  serviceVersion().then((v) => (boardVersion.value = v));
  releaseStatus().then((r) => (release.value = r));
  timer = setInterval(() => {
    if (!document.hidden && !busy.value) load({ quiet: true });
  }, 10_000);
  // A sign-in in progress moves faster than that: a link, then a code, then done.
  fast = setInterval(() => {
    if (!document.hidden) follow();
  }, 2_000);
});
let fast = null;
onUnmounted(() => {
  clearInterval(timer);
  clearInterval(fast);
  clearInterval(waitTimer);
});
</script>

<template>
  <div class="wrap stack">
    <div class="row row--between page-head">
      <div class="page-head__text">
        <h1>Your machines</h1>
        <p class="muted" style="margin: 0">
          Computers running <code class="mono">dutyboard</code> for you. Each one claims duties from the boards
          linked to it and works them with the board's preferred available agents — Claude Code, Codex, Cursor or Antigravity — in a git worktree of its own.
        </p>
      </div>
      <button type="button" class="primary" @click="pairing = true">Pair a machine</button>
    </div>

    <p v-if="loadError" class="notice notice--error" role="alert">{{ loadError }}</p>
    <p v-if="loading" class="muted" role="status">Loading…</p>

    <section v-else-if="!machines.length" class="panel stack" aria-labelledby="first-h">
      <h2 id="first-h" style="margin: 0">Add your first machine</h2>
      <PairMachine @paired="awaitPaired" />
    </section>

    <ul v-else class="machines">
      <li v-for="m in machines" :id="`machine-${m.machine_id}`" :key="m.machine_id" class="panel machine" :class="{ 'machine--focus': focus === m.machine_id, 'machine--open': expanded[m.machine_id] }">
        <div class="machine__head">
          <div class="machine__title">
            <h2 class="machine__name">
              <button type="button" class="machine__toggle" :aria-expanded="!!expanded[m.machine_id]" :aria-controls="`machine-body-${m.machine_id}`" @click="toggle(m)">
                <svg class="machine__chevron" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
                {{ m.name }}
              </button>
            </h2>
            <span class="livedot" :class="m.online ? 'livedot--live' : 'livedot--off'">
              {{ m.online === null ? "presence unknown" : m.online ? "online" : "offline" }}
            </span>
            <span v-if="m.paused" class="badge badge--needs_decision">paused</span>
          </div>
          <button type="button" :disabled="busy" @click="update(m, { paused: !m.paused }, m.paused ? `${m.name} resumed.` : `${m.name} paused: it starts nothing new until resumed.`)">
            {{ m.paused ? "Resume" : "Pause" }}<span class="sr-only">&nbsp;{{ m.name }}</span>
          </button>
        </div>
        <p class="machine__summary small muted">
          <span v-if="m.readiness && waitingOn(m).length" class="badge badge--needs_decision">{{ waitingOn(m).length }} to fix</span>
          <span v-if="m.links.some((l) => l.problem)" class="badge badge--needs_decision">a board has a problem</span>
          <span>{{ m.links.length ? `Works ${m.links.map((l) => l.project_id).join(", ")}` : "No boards yet" }}</span>
          <span>·</span>
          <span>{{ running(m) ? `working on ${running(m)} dut${running(m) === 1 ? "y" : "ies"}` : "idle" }}</span>
          <span>·</span>
          <span>{{ m.os }} {{ m.arch }} · dutyboard {{ m.cli_version || "?" }} · seen {{ m.last_seen_at ? ago(m.last_seen_at) : "never" }}</span>
        </p>

        <div v-if="expanded[m.machine_id]" :id="`machine-body-${m.machine_id}`" class="machine__body stack">
          <p v-if="focus === m.machine_id" class="notice" role="status" style="margin: 0">
            <template v-if="m.online">{{ m.name }} is paired and running.</template>
            <template v-else>{{ m.name }} is paired; it shows as online once <code class="mono">dutyboard</code> runs there.</template>
            Below is what duties need from it. Put a board on it under <em>Boards</em>, or from a board's settings.
          </p>

          <div class="tabs" role="tablist" :aria-label="`${m.name} details`" @keydown="tabKey(m, $event)">
            <button
              v-for="t in machineTabs(m)"
              :id="`mtab-${m.machine_id}-${t.key}`"
              :key="t.key"
              type="button"
              role="tab"
              class="tabs__tab"
              :aria-selected="tabOf(m) === t.key"
              :aria-controls="`mpanel-${m.machine_id}-${t.key}`"
              :tabindex="tabOf(m) === t.key ? 0 : -1"
              @click="selectTab(m, t.key)"
            >
              {{ t.label }}
              <span v-if="t.count" class="tabs__count">{{ t.count }}</span>
              <span v-if="t.alert" class="tabs__alert" aria-hidden="true"></span>
              <span v-if="t.alert" class="sr-only">(needs attention)</span>
            </button>
          </div>

          <section v-if="tabOf(m) === 'ready'" :id="`mpanel-${m.machine_id}-ready`" role="tabpanel" :aria-labelledby="`mtab-${m.machine_id}-ready`" tabindex="0" class="ready stack">
            <div class="row row--between">
              <p class="small" style="margin: 0">What duties need from {{ m.name }}.</p>
              <span class="small muted">
                <template v-if="m.readiness">checked {{ ago(m.readiness.checked_at) }} · </template>
                <button type="button" class="link small" :disabled="busy" @click="checkAgain(m)">Check again</button>
              </span>
            </div>
            <p v-if="!m.readiness" class="small muted" style="margin: 0">
              {{ m.online ? "Not reported yet. A machine checks within a minute of starting; one running an older dutyboard never does — update it." : "Shown once it is online." }}
            </p>
            <ul v-else class="ready__list">
              <li v-for="it in shown(m)" :key="it.key" :class="`ready__item ready__item--${readinessStatus(it).tone}`">
                <span class="ready__mark" aria-hidden="true">{{ readinessStatus(it).mark }}</span>
                <div>
                  <strong>{{ it.label }}</strong>
                  <span v-if="readinessStatus(it).tone === 'optional'" class="small muted"> · {{ readinessStatus(it).label }}</span>
                  <span v-else class="sr-only">: {{ readinessStatus(it).label }}</span>
                  <span v-if="it.boards && it.boards.length" class="small muted"> — for {{ it.boards.join(", ") }}</span>
                  <p v-if="it.detail" class="small" style="margin: 0.1rem 0 0">{{ it.detail }}</p>
                  <p v-if="it.fix && it.state !== 'ok' && !toolRequest(m, it.key)" class="small" style="margin: 0.2rem 0 0">
                    On {{ m.name }}: <code class="mono">{{ it.fix }}</code>
                    <button type="button" class="link small" @click="copy(it.fix)">{{ copied === it.fix ? "Copied" : "Copy" }}</button>
                  </p>
                  <p v-else-if="it.fix && it.state === 'ok'" class="small muted" style="margin: 0.2rem 0 0">Worth doing: <code class="mono">{{ it.fix }}</code></p>

                  <div v-if="toolRequest(m, it.key)" class="ready__work stack">
                    <template v-for="r in [toolRequest(m, it.key)]" :key="r.request_id">
                      <p v-if="r.finished_at" class="small" style="margin: 0" role="status">{{ finishedLabel(r) }}</p>
                      <p v-else class="small" style="margin: 0" role="status">
                        {{ workLabel(r) }}…
                        <span class="muted">{{ r.status === "pending" ? `waiting for ${m.name} to start` : "" }}</span>
                      </p>
                      <template v-if="!r.finished_at && r.prompt && r.prompt.url">
                        <p class="small" style="margin: 0">{{ r.prompt.message }}</p>
                        <p style="margin: 0">
                          <a :href="r.prompt.url" target="_blank" rel="noopener noreferrer" class="btn">{{ r.tool === "deploy_key" ? "Open altengine" : "Open the sign-in page" }}</a>
                        </p>
                        <p v-if="r.prompt.code" style="margin: 0">
                          Code: <code class="mono ready__code">{{ r.prompt.code }}</code>
                          <button type="button" class="link small" @click="copy(r.prompt.code)">{{ copied === r.prompt.code ? "Copied" : "Copy" }}</button>
                        </p>
                        <form v-if="r.prompt.needs_input" class="row" @submit.prevent="sendInput(r)">
                          <label class="sr-only" :for="`paste-${r.request_id}`">{{ r.tool === "deploy_key" ? "Address the page ended on" : "Code from the sign-in page" }}</label>
                          <input :id="`paste-${r.request_id}`" v-model="pasted[r.request_id]" class="mono" autocomplete="off" :placeholder="r.tool === 'deploy_key' ? 'Only if it would not load: paste its address' : 'Paste the code the page shows'" />
                          <button type="submit" :disabled="busy || !(pasted[r.request_id] || '').trim()">Send</button>
                        </form>
                      </template>
                    </template>
                  </div>
                  <p v-else-if="SECRET_KINDS.includes(it.key) && secretsOf(m)" class="small" style="margin: 0.2rem 0 0">
                    <button type="button" class="link small" @click="selectTab(m, 'secrets', { focus: true })">
                      {{ secretsOf(m).lacking ? "Set them" : "See them" }} under Secrets<span class="sr-only"> for {{ m.name }}</span>
                    </button>
                  </p>
                  <div v-else-if="it.actions && it.actions.length && it.state === 'todo'" class="row" style="margin-top: 0.3rem">
                    <button
                      v-if="it.actions.includes('install')"
                      type="button"
                      :disabled="busy || !m.online"
                      :title="m.online ? '' : `${m.name} is offline`"
                      @click="toolWork(m, it, 'install_tool')"
                    >
                      Install<span class="sr-only">&nbsp;{{ it.label }}</span>
                    </button>
                    <button
                      v-if="it.actions.includes('sign_in')"
                      type="button"
                      :disabled="busy || !m.online"
                      :title="m.online ? '' : `${m.name} is offline`"
                      @click="toolWork(m, it, 'sign_in')"
                    >
                      <template v-if="it.key === 'deploy_key'">Connect altengine</template>
                      <template v-else>Sign in<span class="sr-only"> to {{ it.label }}</span></template>
                    </button>
                    <span v-if="m.remote_setup === 'ask'" class="small muted">someone at {{ m.name }} accepts it by running <code class="mono">dutyboard</code> there</span>
                  </div>
                </div>
              </li>
            </ul>
            <p v-if="unneeded(m).length" class="small muted" style="margin: 0">
              Not needed by its boards: {{ unneeded(m).map((it) => it.label).join(", ") }}.
            </p>
          </section>

          <section v-else-if="tabOf(m) === 'boards'" :id="`mpanel-${m.machine_id}-boards`" role="tabpanel" :aria-labelledby="`mtab-${m.machine_id}-boards`" tabindex="0" class="stack">
            <div v-if="m.links.length" class="tablewrap">
              <table>
                <caption class="sr-only">Boards {{ m.name }} works</caption>
                <thead>
                  <tr>
                    <th scope="col">Board</th>
                    <th scope="col">Folder</th>
                    <th scope="col">Now</th>
                    <th scope="col"><span class="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="l in m.links" :key="l.project_id">
                    <td><router-link :to="{ name: 'board', params: { projectId: l.project_id } }">{{ l.project_id }}</router-link></td>
                    <td class="mono small">{{ l.path_hint || "—" }}</td>
                    <td>
                      <p v-if="l.problem" class="notice notice--warn small" style="margin: 0 0 0.3rem">{{ l.problem }}</p>
                      <p v-if="l.notice" class="notice small" style="margin: 0 0 0.3rem">{{ l.notice }}</p>
                      <button v-if="l.problem || l.notice || runnerLimited(l)" type="button" class="link small" :disabled="busy" @click="retry(m, l)">
                        Retry now<span class="sr-only"> for {{ l.project_id }}</span>
                      </button>
                      <span v-if="!l.runs.length" class="muted">idle</span>
                      <ul v-else class="runs">
                        <li v-for="r in l.runs" :key="r.duty_id">
                          <DutyLink class="mono small" :project-id="l.project_id" :duty-id="r.duty_id">{{ r.duty_id }}</DutyLink>
                          {{ runStateLabel(r.state) }}<span v-if="r.detail" class="muted small"> — {{ r.detail }}</span>
                        </li>
                      </ul>
                    </td>
                    <td><button type="button" class="link small" :disabled="busy" @click="unlink(m, l)">Unlink</button></td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-else class="muted small" style="margin: 0">No boards linked yet.</p>

            <ul v-if="openSetups(m).length" class="runs small">
              <li v-for="r in openSetups(m)" :key="r.request_id">
                Setting up {{ r.project_id }} in <span class="mono">{{ r.path }}</span>: {{ r.status }}
                <span v-if="r.status === 'pending' && m.remote_setup === 'ask'" class="muted">
                  — waiting for someone at {{ m.name }} to run <code class="mono">dutyboard</code> there and accept it
                </span>
              </li>
            </ul>

            <form v-if="unlinkedBoards(m).length" class="stack" @submit.prevent="requestSetup(m)">
              <div class="field">
                <label :for="`s-board-${m.machine_id}`">Work a board on this machine</label>
                <div class="row">
                  <select :id="`s-board-${m.machine_id}`" v-model="draft(m).project_id" required style="flex: 1 1 14rem; width: auto">
                    <option value="" disabled>Choose a board</option>
                    <option v-for="b in unlinkedBoards(m)" :key="b.project_id" :value="b.project_id">{{ b.name }} ({{ b.project_id }})</option>
                  </select>
                  <button type="submit" :disabled="busy || !draft(m).project_id">Work this board</button>
                </div>
                <p class="hint">It clones the board's repository into its projects folder and starts on its duties.</p>
              </div>
            </form>
          </section>

          <section
            v-else-if="tabOf(m) === 'secrets'"
            :id="`mpanel-${m.machine_id}-secrets`"
            role="tabpanel"
            :aria-labelledby="`mtab-${m.machine_id}-secrets`"
            tabindex="0"
            class="stack"
          >
            <MachineSecrets
              :machine="m"
              :secrets="secretsOf(m).missing"
              :stored="secretsOf(m).stored"
              :board-secrets="secretsOf(m).board"
              :storing="isOpen(toolRequest(m, 'mcp_secrets'))"
              :storing-board="isOpen(toolRequest(m, 'board_secrets'))"
              :disabled="busy"
              @requested="secretsRequested(m, $event)"
            />
          </section>

          <div v-else-if="tabOf(m) === 'agents'" :id="`mpanel-${m.machine_id}-agents`" role="tabpanel" :aria-labelledby="`mtab-${m.machine_id}-agents`" tabindex="0">
            <MachineAgents :machine="m" :disabled="busy" @refresh="checkAgain(m)" @save="(options) => update(m, { agent_options: options }, 'Agent availability saved.')" />
          </div>

          <section v-else :id="`mpanel-${m.machine_id}-settings`" role="tabpanel" :aria-labelledby="`mtab-${m.machine_id}-settings`" tabindex="0" class="stack">
            <div class="field">
              <label :for="`s-max-${m.machine_id}`">Sessions at once</label>
              <input
                :id="`s-max-${m.machine_id}`"
                type="number"
                min="1"
                max="10"
                :value="m.max_sessions"
                :disabled="busy"
                @change="saveSetting(m, 'max_sessions', Number($event.target.value), $event.target)"
              />
              <p class="hint">Across every board. Claude's plan limits are shared, so more sessions use them up faster.</p>
            </div>
            <div class="field">
              <label :for="`s-remote-${m.machine_id}`">Setups asked for here</label>
              <select :id="`s-remote-${m.machine_id}`" :value="m.remote_setup" :disabled="busy" @change="saveSetting(m, 'remote_setup', $event.target.value, $event.target)">
                <option value="auto">Happen automatically</option>
                <option value="ask">Wait for someone at the machine</option>
              </select>
            </div>
            <div class="field">
              <label class="row" style="gap: 0.5rem">
                <input
                  type="checkbox"
                  :checked="m.chats_shared"
                  :disabled="busy"
                  @change="update(m, { chats_shared: $event.target.checked }, $event.target.checked ? `People on ${m.name}'s boards can chat with its agents.` : `Only you chat with ${m.name}'s agents now.`)"
                />
                People on its boards can chat with its agents
              </label>
              <p class="hint">Off, only you can. A chat reads the boards it shares with this machine and their files here, and you can read those conversations on this machine.</p>
            </div>
            <p class="small muted" style="margin: 0">Agents run under <span class="mono">{{ m.agent_prefix }}/…</span></p>
            <div class="machine__danger stack">
              <p class="small" style="margin: 0">Revoking stops {{ m.name }} at once and forgets every board. Running <code class="mono">dutyboard</code> there again pairs it as a new machine.</p>
              <div><button type="button" class="danger" :disabled="busy" @click="revoke(m)">Revoke {{ m.name }}</button></div>
            </div>
          </section>
        </div>
      </li>
    </ul>

    <details v-if="!loading" class="versions small" :open="mismatch || !!release?.update_available">
      <summary>
        Versions:
        <template v-if="release?.update_available">v{{ release.latest }} is out</template>
        <template v-else-if="mismatch">console and board versions differ</template>
        <template v-else-if="boardVersion === consoleVersion">console and board {{ consoleVersion }}</template>
        <template v-else>console {{ consoleVersion }}</template>
      </summary>
      <div class="stack">
        <p class="muted" style="margin: 0">
          Console <strong>{{ consoleVersion }}</strong> ·
          board <strong>{{ boardVersion || "…" }}</strong>
          <template v-for="m in machines" :key="m.machine_id">
            · {{ m.name }} <strong>{{ m.cli_version || "?" }}</strong>
          </template>
        </p>
        <p v-if="release?.update_available" class="hint" style="margin: 0">
          DutyBoard v{{ release.latest }} is the newest release. Whoever deployed this one updates the board and the
          console in altengine —
          <a :href="deployLink(release.app || config.app)" target="_blank" rel="noopener noreferrer">update your DutyBoard</a>
          — machines update separately.
        </p>
        <p v-else-if="release?.latest" class="muted" style="margin: 0">v{{ release.latest }} is the newest release.</p>
        <p v-if="mismatch" class="hint" style="margin: 0">
          The console and board function versions differ. Reload the console after an upgrade;
          the board and console are upgraded together in altengine by whoever deployed them —
          <a :href="deployLink(config.app)" target="_blank" rel="noopener noreferrer">upgrade your DutyBoard</a>.
        </p>
        <p class="muted" style="margin: 0">Machine CLI versions are independent of the console and board.</p>
        <p style="margin: 0">
          API URL, for pairing a machine: <code class="mono">{{ config.api }}</code>
          <button type="button" class="link small" @click="copy(config.api)">{{ copied === config.api ? "Copied" : "Copy" }}</button>
        </p>
      </div>
    </details>

    <SidePanel v-if="pairing" label="Pair a machine" @close="pairing = false">
      <PairMachine in-panel @paired="awaitPaired" @close="pairing = false" />
    </SidePanel>
    <DutyDrawer v-if="reading" :key="reading.dutyId" :project-id="reading.projectId" :duty-id="reading.dutyId" @close="closeDuty" />
  </div>
</template>

<style scoped>
.machine--focus { outline: 2px solid var(--accent); outline-offset: 2px; }
.machine__head { display: flex; align-items: center; justify-content: space-between; gap: 0.6rem; flex-wrap: wrap; }
.machine__title { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; min-width: 0; }
.machine__name { margin: 0; font-size: 1.15rem; }
button.machine__toggle {
  display: inline-flex; align-items: center; gap: 0.4rem;
  background: none; border: 0; padding: 0.15rem 0.3rem 0.15rem 0; margin: 0;
  font: inherit; color: inherit; text-align: left; overflow-wrap: anywhere;
}
button.machine__toggle:hover:not(:disabled) { background: none; color: var(--accent); }
.machine__chevron { flex: none; color: var(--text-dim); transition: transform 0.15s ease; }
.machine--open .machine__chevron { transform: rotate(90deg); }
.machine__summary { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.45rem; margin: 0.35rem 0 0 1.4rem; }
.machine__body { margin-top: 0.9rem; }
.machine__body > [role="tabpanel"] { padding-top: 0.25rem; }
.ready > .ready__list { margin-top: 0.75rem; }
.page-head__text { flex: 1 1 32rem; min-width: 0; }
.machine__danger { border-top: 1px solid var(--border); padding-top: 0.9rem; }
.versions summary { cursor: pointer; color: var(--text-dim); }
.versions > .stack { margin-top: 0.6rem; }
.versions code + .link { margin-left: 0.4rem; }
.ready__list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.5rem; }
.ready__item { display: grid; grid-template-columns: 1.4rem 1fr; gap: 0.4rem; align-items: start; }
.ready__mark { font-weight: 700; text-align: center; }
.ready__item--ok .ready__mark { color: var(--ok); }
.ready__item--todo .ready__mark { color: var(--warn); }
.ready__item--optional .ready__mark,
.ready__item--unknown .ready__mark { color: var(--text-dim); }
.ready code { overflow-wrap: anywhere; }
.ready code + .link { margin-left: 0.4rem; }
.ready__work { margin-top: 0.4rem; padding: 0.6rem; border: 1px solid var(--border); border-radius: 6px; }
.ready__code { font-size: 1.15rem; letter-spacing: 0.08em; }
.ready__work input { flex: 1 1 14rem; min-width: 0; }
</style>
