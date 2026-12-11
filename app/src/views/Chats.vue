<script setup>
// Chats with agents (docs/design/chats.md): your conversations with any agent on a machine you can use,
// outside any duty. The agent reads the boards the chat reaches and their files, and files duties when
// you ask; it changes no project itself.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { api, getDocs, subscribeLive } from "../lib/altengine.js";
import { statusLabel } from "../lib/duties.js";
import { markdown } from "../lib/markdown.js";
import { useToast } from "../lib/toast.js";
import {
  ACTION_LABELS,
  approveCard,
  attachFileToDuty,
  chatFileUrl,
  fileSize,
  namedFile,
  removeChatFile,
  uploadChatFile,
  cardDuty,
  cardDutyIds,
  chatAgents,
  chatMessages,
  chatState,
  deleteChat,
  getChat,
  listChats,
  optionLabel,
  renameChat,
  sendChat,
  startChat,
  stopChat,
  switchChat,
} from "../lib/chats.js";

const props = defineProps({ chatId: { type: String, default: "" } });
const router = useRouter();
const route = useRoute();
const { error, notice } = useToast();

const chats = ref([]);
const listError = ref("");
const chat = ref(null);
const messages = ref([]);
const olderCursor = ref(null);
const loadingChat = ref(false);
// The running turn's trail: each step the agent takes before it answers, live (docs/design/chats.md).
const trail = ref([]);
const trailTurn = ref("");
const trailBox = ref(null);
const draft = ref("");
const sending = ref(false);
const now = ref(Date.now());
const transcript = ref(null);
const composer = ref(null);

// Starting a chat: the machines you can use, each with its agents and the boards a chat there reaches.
const machines = ref(null);
const machinesError = ref("");
const machineId = ref("");
const optionKey = ref("");
// "Ask about this board" opens a new chat with `?board=<id>`: only machines whose chats reach it.
const focus = computed(() => (!props.chatId && typeof route.query.board === "string" ? route.query.board : ""));
const reaches = (m) => !focus.value || m.boards.some((b) => b.project_id === focus.value);
const offered = computed(() => (machines.value || []).filter(reaches));
const focusName = computed(() => {
  for (const m of machines.value || []) for (const b of m.boards) if (b.project_id === focus.value) return b.name;
  return focus.value;
});
const machine = computed(() => offered.value.find((m) => m.machine_id === machineId.value) || null);
const options = computed(() => (machine.value ? machine.value.options : []));
const optionOf = (o) => JSON.stringify([o.agent, o.model || "", o.effort || ""]);
const option = computed(() => options.value.find((o) => optionOf(o) === optionKey.value) || null);

const state = computed(() => (chat.value ? chatState(chat.value, now.value) : "idle"));
const busy = computed(() => state.value === "queued" || state.value === "running");
const someoneElses = computed(() => chat.value && chat.value.machine_owner_uid !== chat.value.owner_uid);

async function loadList() {
  try {
    chats.value = await listChats();
    listError.value = "";
  } catch (err) {
    listError.value = err.message || String(err);
  }
}

async function loadMachines() {
  machinesError.value = "";
  try {
    machines.value = (await chatAgents()).machines;
    pickMachine();
  } catch (err) {
    machinesError.value = err.message || String(err);
  }
}

function pickMachine() {
  const usable = offered.value.filter((m) => m.chats && m.options.length);
  if (!machine.value && usable.length) machineId.value = usable[0].machine_id;
}
watch(focus, pickMachine);

watch(options, (list) => {
  if (!list.some((o) => optionOf(o) === optionKey.value)) optionKey.value = list.length ? optionOf(list[0]) : "";
});

let read = 0;
async function loadChat({ scroll = true } = {}) {
  const id = props.chatId;
  const mine = ++read;
  if (!id) {
    chat.value = null;
    messages.value = [];
    return;
  }
  loadingChat.value = !chat.value || chat.value.key !== id;
  try {
    const [row, page] = await Promise.all([getChat(id), chatMessages(id)]);
    if (mine !== read) return;
    chat.value = row;
    messages.value = page.rows.slice().reverse();
    olderCursor.value = page.cursor;
    loadDuties();
    loadPreviews();
    if (!busy.value) {
      trail.value = [];
      trailTurn.value = "";
    } else if (!trail.value.length) {
      // A tab opened mid-turn: what the agent did so far.
      getDocs("chat_trails", [id])
        .then((res) => {
          const doc = (res.documents || [])[0];
          if (doc && doc.data.turn_id === chat.value?.turn_id && !trail.value.length) {
            trail.value = doc.data.steps || [];
            trailTurn.value = doc.data.turn_id;
            scrollTrail();
          }
        })
        .catch(() => {});
    }
  } catch (err) {
    if (mine === read) error.value = err.message || String(err);
  } finally {
    if (mine === read) loadingChat.value = false;
  }
  if (scroll) {
    await nextTick();
    if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight;
  }
}

async function loadOlder() {
  if (!olderCursor.value || !chat.value) return;
  const page = await chatMessages(chat.value.key, olderCursor.value);
  messages.value = [...page.rows.slice().reverse(), ...messages.value];
  olderCursor.value = page.cursor;
  loadDuties();
}

// The duties the chat's cards are about, read as you can see them, and kept current from their boards.
const duties = ref({});
let dutiesRead = 0;
async function loadDuties() {
  const ids = cardDutyIds(messages.value);
  const mine = ++dutiesRead;
  if (!ids.length) {
    duties.value = {};
    watchBoards([]);
    return;
  }
  try {
    const res = await getDocs("duties", ids);
    if (mine !== dutiesRead) return;
    const found = {};
    for (const d of res.documents || []) found[String(d.key)] = { ...d.data, key: String(d.key) };
    duties.value = found;
    watchBoards(Object.values(found).map((d) => d.project_id));
  } catch {
    // Cards still show what they say; only the live status is missing.
  }
}

let boardsLive = null;
let watched = "";
let dutiesSoon = null;
function watchBoards(projectIds) {
  const ids = [...new Set(projectIds.filter(Boolean))].sort().slice(0, 20);
  if (ids.join() === watched) return;
  watched = ids.join();
  if (boardsLive) boardsLive.close();
  boardsLive = null;
  if (!ids.length) return;
  boardsLive = subscribeLive({ mintWith: () => api("/live/boards", { project_ids: ids }) }, (frame) => {
    const id = frame && frame.data && frame.data.duty_id;
    if (!id || !cardDutyIds(messages.value).includes(id)) return;
    clearTimeout(dutiesSoon);
    dutiesSoon = setTimeout(loadDuties, 400);
  });
}

const deciding = ref("");
async function decide(m, approve) {
  if (approve === false || window.confirm(`${ACTION_LABELS[m.card.action] || m.card.action} on ${m.card.project_name}: ${m.text}\n\nThis runs now, as you.`)) {
    deciding.value = m.key;
    try {
      const res = await approveCard(chat.value.key, m.key, approve);
      if (res.card.state === "failed") error.value = `Not done: ${res.card.error}`;
      await loadChat({ scroll: false });
    } catch (err) {
      error.value = err.message || String(err);
    } finally {
      deciding.value = "";
    }
  }
}

// Files for the next message: uploaded as soon as they are chosen, pasted or dropped, so the send only
// names them. `id` is local; `file_id` is the board's once reserved.
const staged = ref([]);
const fileInput = ref(null);
const dragging = ref(false);
let stagedSeq = 0;
const uploading = computed(() => staged.value.some((f) => !f.file_id || f.progress < 100));

function addFiles(list) {
  const files = [...list].map((f, i) => namedFile(f, i));
  for (const file of files) {
    staged.value = [...staged.value, { id: ++stagedSeq, name: file.name, size: file.size, progress: 0, file_id: "", error: "" }];
    const entry = staged.value[staged.value.length - 1]; // the reactive one, so progress shows
    uploadChatFile(file, chat.value?.key, (pct) => (entry.progress = pct))
      .then((id) => {
        entry.file_id = id;
        entry.progress = 100;
      })
      .catch((err) => {
        entry.error = err.message || String(err);
      });
  }
}

function pickFiles(e) {
  addFiles(e.target.files || []);
  e.target.value = "";
}

// A pasted image or file is attached; text in the same paste still goes into the message.
function onPaste(e) {
  const files = e.clipboardData && e.clipboardData.files;
  if (!files || !files.length) return;
  if (!e.clipboardData.types.includes("text/plain")) e.preventDefault();
  addFiles(files);
}

function onDrop(e) {
  dragging.value = false;
  if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
}

async function unstage(f) {
  staged.value = staged.value.filter((x) => x.id !== f.id);
  if (f.file_id) removeChatFile(f.file_id).catch(() => {});
}

async function openFile(f) {
  // Opened before the URL is known, so the browser counts it as the click's own window.
  const win = window.open("", "_blank");
  try {
    const res = await chatFileUrl(f.file_id);
    if (win) win.location = res.url;
    else window.location.href = res.url;
  } catch (err) {
    if (win) win.close();
    error.value = err.message || String(err);
  }
}

// Previews of the images in the transcript, fetched as they appear.
const previews = ref({});
async function loadPreviews() {
  const want = messages.value
    .flatMap((m) => m.files || [])
    .filter((f) => /^image\//.test(f.content_type) && !(f.file_id in previews.value))
    .slice(-12);
  for (const f of want) {
    previews.value = { ...previews.value, [f.file_id]: "" };
    chatFileUrl(f.file_id)
      .then((res) => (previews.value = { ...previews.value, [f.file_id]: res.url }))
      .catch(() => {});
  }
}

const filedDuties = computed(() => Object.values(duties.value).filter((d) => messages.value.some((m) => m.card?.kind === "duty" && m.card.duty_id === d.key)));
async function toDuty(f, e) {
  const dutyId = e.target.value;
  e.target.value = "";
  if (!dutyId) return;
  try {
    await attachFileToDuty(chat.value.key, f.file_id, dutyId);
    notice.value = `${f.name} attached to “${duties.value[dutyId]?.title || dutyId}”.`;
  } catch (err) {
    error.value = err.message || String(err);
  }
}

async function send() {
  const text = draft.value.trim();
  const ready = staged.value.filter((f) => f.file_id && !f.error);
  if ((!text && !ready.length) || sending.value || uploading.value) return;
  sending.value = true;
  error.value = notice.value = "";
  const fileIds = ready.map((f) => f.file_id);
  try {
    if (chat.value) {
      const res = await sendChat(chat.value.key, text, fileIds);
      draft.value = "";
      staged.value = [];
      if (res.steered && state.value === "running") notice.value = "Sent to the agent at work: it reads it at its next step.";
      await loadChat();
    } else {
      if (!machine.value || !option.value) throw new Error("choose a machine and an agent first");
      const res = await startChat(machine.value.machine_id, option.value, text, focus.value, fileIds);
      draft.value = "";
      staged.value = [];
      if (res.machine_online === false) notice.value = `${machine.value.name} is offline: it answers when it is back.`;
      await router.push({ name: "chat", params: { chatId: res.chat.chat_id } });
    }
    loadList();
  } catch (err) {
    error.value = err.message || String(err);
  } finally {
    sending.value = false;
  }
}

function onKey(e) {
  // Enter sends; Shift+Enter is a new line, as in most chat apps.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
}

async function stop() {
  try {
    await stopChat(chat.value.key);
    await loadChat({ scroll: false });
  } catch (err) {
    error.value = err.message || String(err);
  }
}

// Going on with another agent, here or on another machine: the conversation is the chat's, so the new
// agent reads it from the start.
const switching = ref(false);
const switchMachineId = ref("");
const switchKey = ref("");
const switchMachine = computed(() => (machines.value || []).find((m) => m.machine_id === switchMachineId.value) || null);
const switchOptions = computed(() => (switchMachine.value ? switchMachine.value.options : []));
const switchOption = computed(() => switchOptions.value.find((o) => optionOf(o) === switchKey.value) || null);
const switchSame = computed(() => !!chat.value && switchMachineId.value === chat.value.machine_id && !!switchOption.value && optionOf(switchOption.value) === optionOf(chat.value.option || {}));
watch(switchOptions, (list) => {
  if (!list.some((o) => optionOf(o) === switchKey.value)) switchKey.value = list.length ? optionOf(list[0]) : "";
});

async function openSwitch() {
  switching.value = true;
  switchMachineId.value = chat.value.machine_id;
  switchKey.value = optionOf(chat.value.option || {});
  if (!machines.value) await loadMachines();
}

async function doSwitch() {
  if (!switchOption.value || switchSame.value) return;
  try {
    await switchChat(chat.value.key, switchMachineId.value, switchOption.value);
    switching.value = false;
    await Promise.all([loadChat(), loadList()]);
  } catch (err) {
    error.value = err.message || String(err);
  }
}

async function rename() {
  const title = window.prompt("Rename this chat", chat.value.title || "");
  if (title == null || !title.trim()) return;
  try {
    await renameChat(chat.value.key, title.trim());
    await Promise.all([loadChat({ scroll: false }), loadList()]);
  } catch (err) {
    error.value = err.message || String(err);
  }
}

async function remove(target = chat.value) {
  if (!window.confirm(`Delete "${target.title || "this chat"}" and all its messages?`)) return;
  try {
    await deleteChat(target.key);
    notice.value = "Chat deleted.";
    chats.value = chats.value.filter((c) => c.key !== target.key);
    if (props.chatId === target.key) await router.push({ name: "chats" });
    loadList();
  } catch (err) {
    error.value = err.message || String(err);
  }
}

function newChat() {
  router.push({ name: "chats" });
}

// Replies and the agent's progress arrive on your own channel.
let live = null;
let ticker = null;
onMounted(() => {
  loadList();
  loadMachines();
  loadChat();
  live = subscribeLive({ mintWith: () => api("/live/me") }, (frame) => {
    const data = frame && frame.data;
    if (!data || !data.chat_id) return;
    if (data.t === "chat_activity") {
      if (chat.value && data.chat_id === chat.value.key) {
        if (data.turn_id && data.turn_id !== trailTurn.value) {
          trail.value = [];
          trailTurn.value = data.turn_id;
        }
        trail.value = [...trail.value, ...(data.steps || (data.line ? [{ k: "tool", t: data.line, at: Date.now() }] : []))].slice(-200);
        scrollTrail();
      }
      return;
    }
    if (data.t !== "chat") return;
    loadList();
    if (chat.value && data.chat_id === chat.value.key) {
      if (data.status === "deleted") router.push({ name: "chats" });
      else loadChat();
    }
  });
  ticker = setInterval(() => (now.value = Date.now()), 30_000);
});
onBeforeUnmount(() => {
  if (live) live.close();
  if (boardsLive) boardsLive.close();
  clearTimeout(dutiesSoon);
  clearInterval(ticker);
});

watch(
  () => props.chatId,
  async () => {
    trail.value = [];
    trailTurn.value = "";
    await loadChat();
    composer.value?.focus();
  },
);

async function scrollTrail() {
  await nextTick();
  if (trailBox.value) trailBox.value.scrollTop = trailBox.value.scrollHeight;
  if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight;
}
const STEP_ICONS = { tool: "›", text: "✎", thinking: "💭" };

const when = (at) => (at ? new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
// The list shows the last message as plain text: markdown's marks, not their meaning, would show there.
const plain = (t) => String(t || "").replace(/\*\*|__|`/g, "").replace(/^\s*(#+|>)\s*/gm, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
const preview = (c) => (c.last ? `${c.last.role === "user" ? "You: " : ""}${plain(c.last.text)}` : "");
const author = (m) => (m.steer ? "You, while it worked" : ({ user: "You", agent: "Agent", card: "Agent", error: "Not answered", note: "Chat" })[m.role] || m.role);
const STATE_LABELS = { pending: "Waiting for you", running: "Running…", approved: "Approved", declined: "Declined", failed: "Approved — it failed" };
/** A proposal's fields, as the card lists them: long text set apart. */
const fields = (card) =>
  Object.entries(card.args || {})
    .filter(([k]) => k !== "duty_id")
    .map(([k, v]) => ({ k: k.replace(/_/g, " "), v: typeof v === "string" ? v : JSON.stringify(v), long: typeof v === "string" && (v.length > 120 || v.includes("\n")) }));
</script>

<template>
  <div class="wrap wrap--full chats">
    <aside class="chats-list" aria-labelledby="chats-h">
      <div class="row row--between">
        <h1 id="chats-h" style="margin: 0">Chats</h1>
        <button type="button" class="primary" :disabled="!chatId" @click="newChat">New chat</button>
      </div>
      <p v-if="listError" class="notice notice--error">{{ listError }}</p>
      <ul class="chats-items">
        <li v-for="c in chats" :key="c.key" class="chats-li">
          <button type="button" class="chats-del" :aria-label="`Delete ${c.title || 'chat'}`" title="Delete" @click="remove(c)">×</button>
          <router-link class="chats-item" :class="{ 'chats-item--open': c.key === chatId }" :to="{ name: 'chat', params: { chatId: c.key } }">
            <span class="chats-item-title">{{ c.title || "Untitled chat" }}</span>
            <span class="muted small chats-item-meta">
              {{ c.machine_name }} · {{ optionLabel(c.option || {}) }}
              <span v-if="chatState(c, now) === 'running' || chatState(c, now) === 'queued'" class="badge badge--active">answering</span>
            </span>
            <span class="muted small chats-item-last">{{ preview(c) }}</span>
          </router-link>
        </li>
      </ul>
      <p v-if="!chats.length && !listError" class="muted small">No chats yet.</p>
    </aside>

    <section class="chats-main" aria-live="polite">
      <!-- A new chat: where it runs, then the first message. -->
      <template v-if="!chatId">
        <div class="stack">
          <div>
            <h2 style="margin: 0">New chat</h2>
            <p class="muted" style="margin: 0.25rem 0 0">
              Ask an agent about your boards and their code. It reads, and files duties when you ask — any change to a
              project still goes through a duty.
            </p>
          </div>
          <p v-if="focus" class="row chats-focus">
            <span>About the board <strong>{{ focusName }}</strong></span>
            <router-link class="small" :to="{ name: 'chats' }">Any board</router-link>
          </p>
          <p v-if="machinesError" class="notice notice--error">{{ machinesError }}</p>
          <p v-else-if="machines && focus && !offered.length" class="empty">
            No machine you can chat on works this board.
          </p>
          <p v-else-if="machines && !machines.length" class="empty">
            No machine to chat on: pair one on <router-link :to="{ name: 'runners' }">Machines</router-link>, or join a board a
            machine works.
          </p>
          <div v-else-if="machines && offered.length" class="row chats-pick">
            <label class="field">
              <span>Machine</span>
              <select v-model="machineId">
                <option v-for="m in offered" :key="m.machine_id" :value="m.machine_id" :disabled="!m.chats || !m.options.length">
                  {{ m.name }}{{ m.mine ? " (yours)" : ` (${m.owner_name || "someone else"}'s)` }}{{ m.online === false ? " — offline" : "" }}{{ !m.chats ? " — update it to chat" : "" }}
                </option>
              </select>
            </label>
            <label class="field">
              <span>Agent</span>
              <select v-model="optionKey" :disabled="!options.length">
                <option v-for="o in options" :key="optionOf(o)" :value="optionOf(o)">{{ optionLabel(o) }}</option>
              </select>
            </label>
          </div>
          <p v-if="machine" class="muted small" style="margin: 0">
            Reaches {{ machine.boards.length }} board{{ machine.boards.length === 1 ? "" : "s" }}<template v-if="machine.boards.length">:
              {{ machine.boards.map((b) => b.name).join(", ") }}</template>.
            <template v-if="!machine.mine"> Runs on {{ machine.owner_name || "someone else" }}'s machine: its owner can read the conversation there.</template>
          </p>
        </div>
      </template>

      <template v-else-if="chat">
        <header class="row row--between chats-head">
          <div>
            <h2 style="margin: 0">{{ chat.title || "Untitled chat" }}</h2>
            <p class="muted small" style="margin: 0">
              {{ chat.machine_name }} · {{ optionLabel(chat.option || {}) }}
              <template v-if="someoneElses"> · {{ chat.machine_owner_name || "someone else" }}'s machine: its owner can read this conversation there</template>
            </p>
          </div>
          <div class="row">
            <button type="button" :disabled="busy" :title="busy ? 'Wait for the answer, or stop it' : ''" @click="switching ? (switching = false) : openSwitch()">Switch agent</button>
            <button type="button" @click="rename">Rename</button>
            <button type="button" class="danger" @click="remove()">Delete</button>
          </div>
        </header>
        <form v-if="switching" class="row chats-pick chats-switch" @submit.prevent="doSwitch">
          <p v-if="machinesError" class="notice notice--error">{{ machinesError }}</p>
          <template v-else-if="machines">
            <label class="field">
              <span>Machine</span>
              <select v-model="switchMachineId">
                <option v-for="m in machines" :key="m.machine_id" :value="m.machine_id" :disabled="!m.chats || !m.options.length">
                  {{ m.name }}{{ m.mine ? " (yours)" : ` (${m.owner_name || "someone else"}'s)` }}{{ m.online === false ? " — offline" : "" }}{{ !m.chats ? " — update it to chat" : "" }}
                </option>
              </select>
            </label>
            <label class="field">
              <span>Agent</span>
              <select v-model="switchKey" :disabled="!switchOptions.length">
                <option v-for="o in switchOptions" :key="optionOf(o)" :value="optionOf(o)">{{ optionLabel(o) }}</option>
              </select>
            </label>
            <button type="submit" class="primary" :disabled="busy || !switchOption || switchSame">Switch</button>
            <button type="button" @click="switching = false">Cancel</button>
            <span class="muted small">The new agent reads this conversation and its files from the start.</span>
          </template>
        </form>

        <div ref="transcript" class="chats-transcript">
          <button v-if="olderCursor" type="button" class="link" @click="loadOlder">Earlier messages</button>
          <article v-for="m in messages" :key="m.key" class="chats-msg" :class="[`chats-msg--${m.role}`, m.card && `chats-card--${m.card.state || m.card.kind}`]">
            <div class="muted small">{{ author(m) }} · {{ when(m.at) }}</div>
            <details v-if="m.steps && m.steps.length" class="chats-done-steps">
              <summary class="muted small">{{ m.steps.length }} step{{ m.steps.length === 1 ? "" : "s" }} before this answer</summary>
              <ol class="chats-steps">
                <li v-for="(st, i) in m.steps" :key="i" :class="`chats-step--${st.k}`">
                  <span class="chats-step-icon" aria-hidden="true">{{ STEP_ICONS[st.k] || "›" }}</span>
                  <span v-if="st.k === 'tool'">{{ st.t }}</span>
                  <div v-else class="md" v-html="markdown(st.t)"></div>
                </li>
              </ol>
            </details>
            <div v-if="m.role === 'agent' || (m.role === 'user' && m.text)" class="md" v-html="markdown(m.text)"></div>
            <!-- A duty the agent filed: where it stands now. -->
            <div v-else-if="m.card && m.card.kind === 'duty'" class="chats-card">
              <div class="row">
                <strong>Filed a duty</strong>
                <span v-if="duties[m.card.duty_id]" class="badge" :class="`badge--${duties[m.card.duty_id].status}`">{{ statusLabel(duties[m.card.duty_id].status) }}</span>
                <span v-else class="muted small">removed or out of your sight</span>
              </div>
              <router-link
                v-if="duties[m.card.duty_id]"
                :to="{ name: 'duty', params: { projectId: duties[m.card.duty_id].project_id, dutyId: m.card.duty_id } }"
              >{{ duties[m.card.duty_id].title || m.text }}</router-link>
              <span v-else>{{ m.text }}</span>
            </div>
            <!-- A change the agent proposes: nothing happens until you approve it. -->
            <div v-else-if="m.card && m.card.kind === 'propose'" class="chats-card">
              <div class="row">
                <strong>{{ ACTION_LABELS[m.card.action] || m.card.action }}</strong>
                <span class="muted small">on {{ m.card.project_name }}</span>
                <span class="spacer"></span>
                <span class="small" :class="m.card.state === 'pending' ? '' : 'muted'">{{ STATE_LABELS[m.card.state] || m.card.state }}</span>
              </div>
              <div>{{ m.text }}</div>
              <div v-if="cardDuty(m)" class="small">
                Duty:
                <router-link
                  v-if="duties[cardDuty(m)]"
                  :to="{ name: 'duty', params: { projectId: m.card.project_id, dutyId: cardDuty(m) } }"
                >{{ duties[cardDuty(m)].title }}</router-link>
                <span v-else>{{ m.card.duty_title || cardDuty(m) }}</span>
                <span v-if="duties[cardDuty(m)]" class="badge" :class="`badge--${duties[cardDuty(m)].status}`">{{ statusLabel(duties[cardDuty(m)].status) }}</span>
              </div>
              <dl v-if="fields(m.card).length" class="chats-fields small">
                <template v-for="f in fields(m.card)" :key="f.k">
                  <dt>{{ f.k }}</dt>
                  <dd><pre v-if="f.long" class="chats-long">{{ f.v }}</pre><template v-else>{{ f.v }}</template></dd>
                </template>
              </dl>
              <p v-if="m.card.error" class="notice notice--error small" style="margin: 0">{{ m.card.error }}</p>
              <div v-if="m.card.state === 'pending'" class="row">
                <button type="button" class="primary" :disabled="!!deciding" @click="decide(m, true)">Approve</button>
                <button type="button" :disabled="!!deciding" @click="decide(m, false)">Decline</button>
                <span class="muted small">It runs as you, on {{ m.card.project_name }} only.</span>
              </div>
              <div v-else-if="m.card.decided_by" class="muted small">{{ m.card.decided_by }} · {{ when(m.card.decided_at) }}</div>
            </div>
            <div v-else-if="m.text" class="chats-plain">{{ m.text }}</div>
            <ul v-if="m.files && m.files.length" class="chats-files">
              <li v-for="f in m.files" :key="f.file_id" class="chats-file">
                <button type="button" class="link chats-file-open" :title="`Open ${f.name}`" @click="openFile(f)">
                  <img v-if="previews[f.file_id]" :src="previews[f.file_id]" :alt="f.name" class="chats-thumb" />
                  <span>📎 {{ f.name }}</span>
                  <span class="muted small">{{ fileSize(f.size) }}</span>
                </button>
                <select v-if="filedDuties.length" class="chats-to-duty small" :aria-label="`Attach ${f.name} to a duty`" @change="toDuty(f, $event)">
                  <option value="">Attach to a duty…</option>
                  <option v-for="d in filedDuties" :key="d.key" :value="d.key">{{ d.title }}</option>
                </select>
              </li>
            </ul>
          </article>
          <p v-if="state === 'queued'" class="muted small">Waiting for {{ chat.machine_name }} to pick it up…</p>
          <div v-else-if="state === 'running'" class="chats-working">
            <div class="muted small">Working<template v-if="chat.stopping"> — stopping</template>…</div>
            <ol v-if="trail.length" ref="trailBox" class="chats-steps chats-steps--live" aria-live="polite">
              <li v-for="(st, i) in trail" :key="i" :class="`chats-step--${st.k}`">
                <span class="chats-step-icon" aria-hidden="true">{{ STEP_ICONS[st.k] || "›" }}</span>
                <span v-if="st.k === 'tool'">{{ st.t }}</span>
                <div v-else class="md" v-html="markdown(st.t)"></div>
              </li>
            </ol>
          </div>
          <p v-else-if="state === 'lapsed'" class="notice notice--warn">{{ chat.machine_name }} did not answer. Send it again when it is online.</p>
        </div>
      </template>

      <p v-else-if="loadingChat" class="muted">Loading…</p>
      <p v-else class="empty">This chat was not found.</p>

      <form
        v-if="!chatId || chat"
        class="chats-composer"
        :class="{ 'chats-composer--drop': dragging }"
        @submit.prevent="send"
        @dragover.prevent="dragging = true"
        @dragleave.self="dragging = false"
        @drop.prevent="onDrop"
      >
        <ul v-if="staged.length" class="chats-staged" aria-label="Files for this message">
          <li v-for="f in staged" :key="f.id" class="chats-chip" :class="{ 'chats-chip--error': f.error }">
            <span>📎 {{ f.name }}</span>
            <span class="muted small">{{ f.error ? f.error : f.file_id && f.progress >= 100 ? fileSize(f.size) : `${f.progress}%` }}</span>
            <button type="button" class="chats-chip-x" :aria-label="`Remove ${f.name}`" @click="unstage(f)">×</button>
          </li>
        </ul>
        <label class="sr-only" for="chat-draft">Message</label>
        <textarea
          id="chat-draft"
          ref="composer"
          v-model="draft"
          rows="3"
          :placeholder="busy ? 'Steer it: add to what it is doing…' : chat ? 'Reply…' : 'What would you like to know?'"
          :disabled="sending"
          @keydown="onKey"
          @paste="onPaste"
        ></textarea>
        <div class="row">
          <input ref="fileInput" type="file" multiple class="sr-only" tabindex="-1" @change="pickFiles" />
          <button type="button" title="Attach files — or paste or drop them here" @click="fileInput.click()">📎 Attach</button>
          <span class="muted small">{{ busy ? "It reads what you send now at its next step" : "Enter sends · Shift+Enter for a new line" }}</span>
          <span class="spacer"></span>
          <button v-if="busy" type="button" @click="stop">Stop</button>
          <button type="submit" class="primary" :disabled="sending || uploading || (!draft.trim() && !staged.some((f) => f.file_id)) || (!chat && !option)">{{ busy ? "Send now" : "Send" }}</button>
        </div>
      </form>
    </section>
  </div>
</template>

<style scoped>
.chats {
  display: grid;
  grid-template-columns: minmax(14rem, 20rem) minmax(0, 1fr);
  gap: 1.25rem;
  align-items: start;
}
@media (max-width: 760px) {
  .chats { grid-template-columns: minmax(0, 1fr); }
}
.chats-list { display: grid; gap: 0.75rem; }
.chats-items { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.35rem; }
.chats-item {
  display: grid;
  gap: 0.15rem;
  padding: 0.55rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  text-decoration: none;
}
.chats-item:hover { background: var(--surface-2); }
.chats-li { position: relative; }
.chats-li .chats-item { padding-right: 2rem; }
.chats-del {
  position: absolute;
  top: 0.3rem;
  right: 0.3rem;
  min-height: 0;
  padding: 0.05rem 0.45rem;
  border: 0;
  background: transparent;
  color: var(--text-dim);
  opacity: 0;
}
.chats-li:hover .chats-del, .chats-del:focus-visible { opacity: 1; }
.chats-del:hover { color: var(--danger); }
@media (hover: none) { .chats-del { opacity: 1; } }
.chats-item--open { border-color: var(--accent); background: var(--accent-soft); }
.chats-item-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chats-item-last { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chats-main {
  display: grid;
  gap: 0.9rem;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 1rem;
  min-width: 0;
}
.chats-pick .field { display: grid; gap: 0.25rem; margin-top: 0; }
.chats-transcript {
  display: grid;
  gap: 0.75rem;
  max-height: calc(100vh - var(--topbar-h) - 20rem);
  min-height: 12rem;
  overflow-y: auto;
  align-content: start;
}
.chats-msg { display: grid; gap: 0.25rem; padding: 0.6rem 0.8rem; border-radius: 8px; border: 1px solid var(--border); }
.chats-msg--user { background: var(--surface-2); margin-left: 15%; }
.chats-msg--agent { background: var(--surface); margin-right: 5%; }
.chats-msg--note { background: none; text-align: center; color: var(--text-dim); padding-block: 0.25rem; }
.chats-switch { align-items: flex-end; flex-wrap: wrap; padding: 0.5rem 0; }
.chats-msg--error { background: var(--warn-soft); border-left: 3px solid var(--warn); }
.chats-plain { white-space: pre-wrap; overflow-wrap: anywhere; }
.chats-msg--card { background: var(--surface); margin-right: 5%; border-left: 3px solid var(--accent); }
.chats-card--pending { border-left-color: var(--warn); background: var(--warn-soft); }
.chats-card--declined, .chats-card--running { border-left-color: var(--border-strong); }
.chats-card--failed { border-left-color: var(--danger); }
.chats-card--approved { border-left-color: var(--ok); }
.chats-card { display: grid; gap: 0.4rem; min-width: 0; }
.chats-card a + .badge { margin-left: 0.4rem; }
.chats-card .row { gap: 0.5rem; align-items: center; flex-wrap: wrap; }
.chats-fields { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 0.2rem 0.75rem; margin: 0; }
.chats-fields dt { color: var(--text-dim); }
.chats-fields dd { margin: 0; overflow-wrap: anywhere; }
.chats-long { margin: 0; max-height: 12rem; overflow: auto; white-space: pre-wrap; font: inherit; background: var(--surface-2); padding: 0.4rem 0.5rem; border-radius: 6px; }
.chats-focus { gap: 0.75rem; align-items: baseline; margin: 0; }
.chats-working { display: grid; gap: 0.35rem; }
.chats-steps { list-style: none; margin: 0; padding: 0.4rem 0.6rem; display: grid; gap: 0.3rem; border-left: 2px solid var(--border-strong); font-size: 0.9em; }
.chats-steps--live { max-height: 16rem; overflow-y: auto; }
.chats-steps li { display: grid; grid-template-columns: 1.2rem minmax(0, 1fr); gap: 0.3rem; color: var(--text-dim); overflow-wrap: anywhere; }
.chats-steps .md > :first-child { margin-top: 0; }
.chats-steps .md > :last-child { margin-bottom: 0; }
.chats-step--thinking { font-style: italic; }
.chats-step--text { color: var(--text); }
.chats-done-steps summary { cursor: pointer; }
.chats-composer { display: grid; gap: 0.5rem; border-radius: 8px; }
.chats-composer--drop { outline: 2px dashed var(--accent); outline-offset: 4px; }
.chats-staged, .chats-files { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 0.4rem; }
.chats-chip { display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.2rem 0.3rem 0.2rem 0.6rem; border: 1px solid var(--border); border-radius: 999px; background: var(--surface-2); max-width: 100%; }
.chats-chip--error { border-color: var(--danger); }
.chats-chip-x { min-height: 0; padding: 0 0.4rem; border: 0; background: transparent; }
.chats-file { display: grid; gap: 0.25rem; justify-items: start; }
.chats-file-open { display: grid; gap: 0.2rem; justify-items: start; text-align: left; padding: 0.3rem 0.5rem; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); overflow-wrap: anywhere; }
.chats-thumb { max-width: 14rem; max-height: 10rem; border-radius: 6px; display: block; }
.chats-to-duty { max-width: 14rem; }
.chats-composer textarea { width: 100%; resize: vertical; font: inherit; }
</style>
